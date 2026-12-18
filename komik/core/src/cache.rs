//! Cache dua tingkat: TtlCache (in-memory, untuk server) + DiskCache (file JSON
//! di `~/.komik/cache/`, TTL 10 menit, untuk CLI). Keduanya diakses lewat satu
//! interface `Cache` (get / fresh / set) sehingga caller tidak peduli tier mana
//! yang melayani.
//!
//! Nilai disimpan sebagai `serde_json::Value` (bukan `TtlCache<T>` per-tipe)
//! supaya satu map melayani semua bentuk payload; helper `get_json`/`set_json`
//! memberi tipenya di sisi pemanggil.
//!
//! Stale-while-revalidate: `lookup` mengembalikan `(nilai, masih_segar)`, jadi
//! pemanggil boleh memakai data kedaluwarsa sambil menyegarkan di background.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// TTL default: 10 menit (CLI disk cache + server in-memory).
pub const DEFAULT_TTL: Duration = Duration::from_secs(10 * 60);

/// TTL PENDEK untuk penanda negatif ("chapter ini tidak ada di sumber X",
/// "series kosong"): kalau terlalu panjang, chapter yang baru terbit akan
/// kelihatan hilang. Kegagalan jaringan/429/timeout TIDAK BOLEH masuk sini —
/// hanya kesimpulan pasti dari sumber yang berhasil diakses.
pub const NEGATIVE_TTL: Duration = Duration::from_secs(60);

/// Ambang & langkah sweep amortisasi entri kedaluwarsa (lih. `sweep_expired`).
const SWEEP_THRESHOLD: usize = 4096;
const SWEEP_STEP: usize = 256;
/// Grace stale: entri hanya dibuang bila kedaluwarsa LEBIH LAMA dari ini
/// (1 jam). Pemakai `get`/`lookup` mengandalkan entri stale untuk fallback
/// saat upstream gagal; tidak ada pemakai yang butuh stale lebih tua.
const STALE_GRACE_MS: u64 = 3_600_000;

/// Sumber waktu yang bisa diinjeksi (test deterministik; bukan `Instant`
/// supaya entri disk bisa dipromosikan ke memory tanpa kehilangan sisa umur).
pub type Clock = std::sync::Arc<dyn Fn() -> u64 + Send + Sync>;

/// Statistik penggunaan cache satu instance (snapshot sekali baca).
///
/// Semantik: `hits`/`misses` dihitung di `lookup` — hit = kunci ADA (segar
/// maupun stale, karena stale-while-revalidate tetap melayani), miss = kunci
/// absen. `evictions` hanya menghitung entri yang DIUSIR LRU oleh batas keras
/// (`with_max_entries`); pembersihan entri kedaluwarsa itu housekeeping, bukan
/// eviction, dan sweep amortisasi lama juga tidak dihitung.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CacheStats {
    pub hits: u64,
    pub misses: u64,
    pub evictions: u64,
    pub len: usize,
}

/// Counter internal yang dibagi antar klon `TtlCache` (atomik, tanpa lock
/// tambahan di jalur baca/tulis).
#[derive(Default)]
struct CacheCounters {
    hits: AtomicU64,
    misses: AtomicU64,
    evictions: AtomicU64,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    // Jangan panic kalau thread lain sempat poisoning mutex.
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---------------------------------------------------------------- TtlCache

/// Tier in-memory (server, atau proses CLI yang sama).
#[derive(Clone)]
pub struct TtlCache {
    ttl_ms: u64,
    clock: Clock,
    /// `Arc<Mutex<..>>` (bukan `Mutex` polos) supaya `TtlCache` bisa
    /// di-`Clone` dan klonnya berbagi isi yang SAMA. Dibutuhkan dua fase
    /// search: task background menyelesaikan sumber lambat lalu menulis ke
    /// cache yang sama dengan yang dibaca handler.
    map: Arc<Mutex<HashMap<String, Entry>>>,
    /// Batas keras jumlah entri (`None` = tanpa batas, perilaku lama 100%).
    /// Diisi via builder [`TtlCache::with_max_entries`].
    max_entries: Option<usize>,
    /// Penomoran akses per-instance (dibagi antar klon): `last_access_seq`
    /// entri = urutan terakhir kunci itu di-`lookup`/di-`set`. Evictor LRU
    /// membuang entri dengan seq terkecil.
    seq: Arc<AtomicU64>,
    counters: Arc<CacheCounters>,
}

struct Entry {
    expires_at_ms: u64,
    value: Arc<Value>,
    /// Urutan akses terakhir (makin besar = makin baru dipakai). Diperbarui
    /// di `lookup` (promosi LRU) dan saat insert. Hanya bermakna bila
    /// `max_entries` terpasang — biaya simpan 8 byte, biaya update satu
    /// fetch_add di jalur baca.
    last_access_seq: u64,
}

impl TtlCache {
    pub fn new(ttl: Duration) -> Self {
        TtlCache {
            ttl_ms: ttl.as_millis() as u64,
            clock: std::sync::Arc::new(now_ms),
            map: Arc::new(Mutex::new(HashMap::new())),
            max_entries: None,
            seq: Arc::new(AtomicU64::new(0)),
            counters: Arc::new(CacheCounters::default()),
        }
    }

    pub fn with_clock(ttl: Duration, clock: Clock) -> Self {
        TtlCache {
            ttl_ms: ttl.as_millis() as u64,
            clock,
            map: Arc::new(Mutex::new(HashMap::new())),
            max_entries: None,
            seq: Arc::new(AtomicU64::new(0)),
            counters: Arc::new(CacheCounters::default()),
        }
    }

    /// Builder batas keras LRU: setelah ini, setiap insert membersihkan entri
    /// kedaluwarsa melewati [`STALE_GRACE_MS`] dulu, lalu mengusir entri dengan
    /// `last_access_seq` terkecil sampai `len <= max`. Tanpa ini (`new` /
    /// `with_clock`) cache tetap tanpa batas — 100% kompatibel ke belakang.
    pub fn with_max_entries(mut self, max: usize) -> Self {
        self.max_entries = Some(max);
        self
    }

    pub fn ttl_ms(&self) -> u64 {
        self.ttl_ms
    }

    fn next_seq(&self) -> u64 {
        // +1 supaya seq selalu >= 1 (0 takkan pernah jadi nilai akses sah);
        // konsistensi antar thread tak penting (Relaxed cukup untuk LRU kasar).
        self.seq.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub fn is_fresh(&self, key: &str) -> bool {
        self.lookup(key).map(|(_, f)| f).unwrap_or(false)
    }

    /// `(nilai, masih_segar)`; `None` kalau kunci tidak ada sama sekali.
    /// Hit/miss dihitung di sini (satu-satunya jalur baca), dan akses memajukan
    /// `last_access_seq` (promosi LRU) supaya entri yang baru dibaca selamat
    /// dari eviction.
    pub fn lookup(&self, key: &str) -> Option<(Value, bool)> {
        self.lookup_arc(key)
            .map(|(value, fresh)| ((*value).clone(), fresh))
    }

    /// Varian zero-copy untuk pemanggil yang tidak perlu `Value` eksklusif:
    /// hit cache hanya mengkloning `Arc`, bukan pohon JSON.
    pub fn lookup_arc(&self, key: &str) -> Option<(Arc<Value>, bool)> {
        let now = (self.clock)();
        let mut map = lock(&self.map);
        match map.get_mut(key) {
            Some(e) => {
                e.last_access_seq = self.next_seq();
                self.counters.hits.fetch_add(1, Ordering::Relaxed);
                Some((Arc::clone(&e.value), now < e.expires_at_ms))
            }
            None => {
                self.counters.misses.fetch_add(1, Ordering::Relaxed);
                None
            }
        }
    }

    /// Entri segar saja; `None` kalau absen atau kedaluwarsa.
    pub fn fresh(&self, key: &str) -> Option<Value> {
        self.lookup(key).and_then(|(v, f)| f.then_some(v))
    }

    /// Entri segar sebagai `Arc` — menghindari klon `Value` pada cache hit.
    pub fn fresh_arc(&self, key: &str) -> Option<Arc<Value>> {
        self.lookup_arc(key).and_then(|(v, f)| f.then_some(v))
    }

    /// Entri apa adanya (segar maupun stale).
    pub fn get(&self, key: &str) -> Option<Value> {
        self.lookup(key).map(|(v, _)| v)
    }

    /// Entri apa adanya sebagai `Arc` (segar maupun stale).
    pub fn get_arc(&self, key: &str) -> Option<Arc<Value>> {
        self.lookup_arc(key).map(|(v, _)| v)
    }

    pub fn set(&self, key: &str, value: Value) {
        self.set_arc(key, Arc::new(value));
    }

    fn set_arc(&self, key: &str, value: Arc<Value>) {
        let expires_at_ms = (self.clock)().saturating_add(self.ttl_ms);
        let mut map = lock(&self.map);
        map.insert(
            key.to_string(),
            Entry { expires_at_ms, value, last_access_seq: self.next_seq() },
        );
        self.sweep_expired(&mut map);
        self.enforce_max_entries(&mut map);
    }

    /// Set dengan deadline absolut (dipakai saat mempromosikan entri disk).
    pub fn set_expiring_at(&self, key: &str, expires_at_ms: u64, value: Value) {
        self.set_expiring_at_arc(key, expires_at_ms, Arc::new(value));
    }

    fn set_expiring_at_arc(&self, key: &str, expires_at_ms: u64, value: Arc<Value>) {
        let mut map = lock(&self.map);
        map.insert(
            key.to_string(),
            Entry { expires_at_ms, value, last_access_seq: self.next_seq() },
        );
        self.sweep_expired(&mut map);
        self.enforce_max_entries(&mut map);
    }

    /// Set dengan TTL spesifik per-entri (dipakai negative-cache).
    pub fn set_expiring_in(&self, key: &str, ttl: Duration, value: Value) {
        self.set_expiring_in_arc(key, ttl, Arc::new(value));
    }

    fn set_expiring_in_arc(&self, key: &str, ttl: Duration, value: Arc<Value>) {
        let expires_at_ms = (self.clock)().saturating_add(ttl.as_millis() as u64);
        let mut map = lock(&self.map);
        map.insert(
            key.to_string(),
            Entry { expires_at_ms, value, last_access_seq: self.next_seq() },
        );
        self.sweep_expired(&mut map);
        self.enforce_max_entries(&mut map);
    }

    /// Sweep amortisasi entri kedaluwarsa. Dipanggil dalam lock yang sama
    /// dengan insert. Hanya dijalankan saat `len` melewati `SWEEP_THRESHOLD`
    /// DAN `len % SWEEP_STEP == 0` (jadi tidak O(n) di setiap insert — saat
    /// cache masih segar & normal, sweep jarang berjalan). Hanya entri yang
    /// kedaluwarsa LEBIH LAMA dari `STALE_GRACE_MS` yang dibuang; entri segar
    /// dan stale-dalam-grace tidak pernah hilang di jalur ini (bukan LRU).
    fn sweep_expired(&self, map: &mut HashMap<String, Entry>) {
        if map.len() < SWEEP_THRESHOLD || !map.len().is_multiple_of(SWEEP_STEP) {
            return;
        }
        let now = (self.clock)();
        map.retain(|_, e| now < e.expires_at_ms.saturating_add(STALE_GRACE_MS));
    }

    /// Batas keras LRU (dipanggil dalam lock yang sama dengan insert, SETELAH
    /// `sweep_expired`). Tanpa `with_max_entries` ini no-op — perilaku lama.
    /// Dengan cap: (1) entri kedaluwarsa melewati `STALE_GRACE_MS` dibersihkan
    /// DULU (housekeeping — mereka memang harusnya hilang, jadi tidak dihitung
    /// sebagai eviction); (2) sisanya diusir LRU (seq terkecil) sampai
    /// `len <= max`, dan setiap pengusiran itu dihitung di `stats().evictions`.
    ///
    /// Biaya O(n) per insert dengan cap (n <= max, mis. 4096) — skala kecil,
    /// tidak perlu struktur data LRU penuh.
    fn enforce_max_entries(&self, map: &mut HashMap<String, Entry>) {
        let max = match self.max_entries {
            Some(m) => m,
            None => return,
        };
        let now = (self.clock)();
        map.retain(|_, e| now < e.expires_at_ms.saturating_add(STALE_GRACE_MS));
        while map.len() > max {
            let victim = map
                .iter()
                .min_by_key(|(_, e)| e.last_access_seq)
                .map(|(k, _)| k.clone());
            match victim {
                Some(k) => {
                    map.remove(&k);
                    self.counters.evictions.fetch_add(1, Ordering::Relaxed);
                }
                None => break,
            }
        }
    }

    pub fn remove(&self, key: &str) {
        lock(&self.map).remove(key);
    }

    pub fn clear(&self) {
        lock(&self.map).clear();
    }

    pub fn len(&self) -> usize {
        lock(&self.map).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Snapshot statistik (hit/miss/eviction/len) — dihitung dari counter
    /// atomik + `len` saat ini; murah, aman dipanggil kapan pun.
    pub fn stats(&self) -> CacheStats {
        CacheStats {
            hits: self.counters.hits.load(Ordering::Relaxed),
            misses: self.counters.misses.load(Ordering::Relaxed),
            evictions: self.counters.evictions.load(Ordering::Relaxed),
            len: self.len(),
        }
    }

    pub fn fresh_json<T: for<'de> Deserialize<'de>>(&self, key: &str) -> Option<T> {
        self.fresh_json_arc(key)
    }

    /// Deserialize langsung dari `Arc<Value>` tanpa klon pohon JSON dulu.
    pub fn fresh_json_arc<T: for<'de> Deserialize<'de>>(&self, key: &str) -> Option<T> {
        let value = self.fresh_arc(key)?;
        T::deserialize(value.as_ref()).ok()
    }

    /// Alias API lama: entri segar saja.
    pub fn get_json<T: for<'de> Deserialize<'de>>(&self, key: &str) -> Option<T> {
        self.fresh_json(key)
    }

    pub fn set_json<T: Serialize>(&self, key: &str, value: &T) -> anyhow::Result<()> {
        self.set(key, serde_json::to_value(value)?);
        Ok(())
    }
}

// --------------------------------------------------------------- DiskCache

/// Tier disk (CLI). Satu file JSON per kunci; tulisan atomic (tmp + rename)
/// supaya cache tidak pernah separuh tertulis.
#[derive(Clone)]
pub struct DiskCache {
    dir: PathBuf,
    ttl_ms: u64,
    clock: Clock,
}

#[derive(Serialize, Deserialize)]
struct DiskEntry {
    key: String,
    expires_at_ms: u64,
    value: Value,
}

impl DiskCache {
    pub fn new(dir: impl Into<PathBuf>, ttl: Duration) -> Self {
        DiskCache {
            dir: dir.into(),
            ttl_ms: ttl.as_millis() as u64,
            clock: std::sync::Arc::new(now_ms),
        }
    }

    pub fn with_clock(dir: impl Into<PathBuf>, ttl: Duration, clock: Clock) -> Self {
        DiskCache {
            dir: dir.into(),
            ttl_ms: ttl.as_millis() as u64,
            clock,
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Direktori default CLI: `~/.komik/cache`.
    pub fn default_dir() -> PathBuf {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        home.join(".komik").join("cache")
    }

    fn path_for(&self, key: &str) -> PathBuf {
        let safe: String = key
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '_' })
            .take(48)
            .collect();
        self.dir
            .join(format!("{:016x}-{}.json", fnv1a(key.as_bytes()), safe))
    }

    fn load_raw(&self, key: &str) -> Option<(String, DiskEntry)> {
        let path = self.path_for(key);
        let raw = fs::read_to_string(&path).ok()?;
        serde_json::from_str(&raw).ok().map(|entry| (raw, entry))
    }

    fn load(&self, key: &str) -> Option<DiskEntry> {
        self.load_raw(key).map(|(_, entry)| entry)
    }

    /// Satu baca disk mengembalikan nilai dan deadline. Dipakai `Cache::lookup`
    /// supaya promosi memory tidak membaca file yang sama dua kali.
    fn lookup_with_expiry(&self, key: &str) -> Option<(Arc<Value>, bool, u64)> {
        let (_, entry) = self.load_raw(key)?;
        let fresh = (self.clock)() < entry.expires_at_ms;
        Some((Arc::new(entry.value), fresh, entry.expires_at_ms))
    }

    pub fn lookup(&self, key: &str) -> Option<(Value, bool)> {
        let entry = self.load(key)?;
        let fresh = (self.clock)() < entry.expires_at_ms;
        Some((entry.value, fresh))
    }

    /// Deadline absolut entri (dipakai saat mempromosikan ke tier memory).
    pub fn expires_at_ms(&self, key: &str) -> Option<u64> {
        self.load(key).map(|e| e.expires_at_ms)
    }

    pub fn fresh(&self, key: &str) -> Option<Value> {
        self.lookup(key).and_then(|(v, f)| f.then_some(v))
    }

    pub fn get(&self, key: &str) -> Option<Value> {
        self.lookup(key).map(|(v, _)| v)
    }

    pub fn set(&self, key: &str, value: Value) -> anyhow::Result<()> {
        self.set_expiring_in(key, Duration::from_millis(self.ttl_ms), value)
    }

    /// Set dengan TTL spesifik per-entri (negative-cache: TTL pendek).
    pub fn set_expiring_in(&self, key: &str, ttl: Duration, value: Value) -> anyhow::Result<()> {
        fs::create_dir_all(&self.dir)?;
        let entry = DiskEntry {
            key: key.to_string(),
            expires_at_ms: (self.clock)().saturating_add(ttl.as_millis() as u64),
            value,
        };
        let path = self.path_for(key);
        let tmp = self
            .dir
            .join(format!(".tmp-{}-{}.json", std::process::id(), nonce()));
        let write = (|| -> anyhow::Result<()> {
            let mut f = fs::File::create(&tmp)?;
            f.write_all(&serde_json::to_vec(&entry)?)?;
            f.flush()?;
            Ok(())
        })()
        .and_then(|()| fs::rename(&tmp, &path).map_err(Into::into));
        if write.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        write
    }

    pub fn remove(&self, key: &str) -> anyhow::Result<()> {
        match fs::remove_file(self.path_for(key)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
}

fn nonce() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    N.fetch_add(1, Ordering::Relaxed)
}

/// FNV-1a 64-bit: nama file cache pendek & stabil tanpa dep baru.
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

// -------------------------------------------------------------------- Cache

/// Satu interface untuk kedua tier: memory selalu aktif, disk opsional.
#[derive(Clone)]
pub struct Cache {
    mem: TtlCache,
    disk: Option<DiskCache>,
}

impl Cache {
    /// Mode server: in-memory saja.
    pub fn memory(ttl: Duration) -> Self {
        Cache { mem: TtlCache::new(ttl), disk: None }
    }

    /// In-memory dengan clock injeksi (test deterministik).
    pub fn memory_with_clock(ttl: Duration, clock: Clock) -> Self {
        Cache { mem: TtlCache::with_clock(ttl, clock), disk: None }
    }

    /// Mode CLI: memory + disk.
    pub fn with_disk(ttl: Duration, dir: impl Into<PathBuf>) -> Self {
        Cache {
            mem: TtlCache::new(ttl),
            disk: Some(DiskCache::new(dir, ttl)),
        }
    }

    pub fn default_disk(ttl: Duration) -> Self {
        Cache::with_disk(ttl, DiskCache::default_dir())
    }

    pub fn has_disk(&self) -> bool {
        self.disk.is_some()
    }

    /// Builder batas keras LRU diteruskan ke tier memory (`TtlCache`); tier
    /// disk tak perlu cap (satu file per kunci, ukuran dibatasi pemakai).
    pub fn with_max_entries(mut self, max: usize) -> Self {
        self.mem = self.mem.with_max_entries(max);
        self
    }

    /// Statistik tier memory (disk tidak dihitung — hit disk dipromosikan ke
    /// memory dan tercatat di sana).
    pub fn stats(&self) -> CacheStats {
        self.mem.stats()
    }

    pub fn disk_dir(&self) -> Option<&Path> {
        self.disk.as_ref().map(|d| d.dir())
    }

    /// `(nilai, masih_segar)`; mem-promote hit disk ke memory supaya
    /// pembacaan berikutnya tidak menyentuh filesystem. File disk dibaca
    /// tepat sekali (nilai + deadline diambil dari `DiskEntry` yang sama).
    pub fn lookup(&self, key: &str) -> Option<(Value, bool)> {
        self.lookup_arc(key)
            .map(|(value, fresh)| ((*value).clone(), fresh))
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(crate) fn mem_get_arc_for_test(&self, key: &str) -> Option<Arc<Value>> {
        self.mem.get_arc(key)
    }

    #[cfg(test)]
    pub(crate) fn mem_clear_for_test(&self) {
        self.mem.clear();
    }

    #[cfg(test)]
    pub(crate) fn mem_expires_at_for_test(&self, key: &str) -> Option<u64> {
        lock(&self.mem.map).get(key).map(|e| e.expires_at_ms)
    }

    #[cfg(test)]
    pub(crate) fn disk_expires_at_for_test(&self, key: &str) -> Option<u64> {
        self.disk.as_ref()?.expires_at_ms(key)
    }

    /// Varian `Arc<Value>` dari [`Cache::lookup`].
    pub fn lookup_arc(&self, key: &str) -> Option<(Arc<Value>, bool)> {
        if let Some(hit) = self.mem.lookup_arc(key) {
            return Some(hit);
        }
        let disk = self.disk.as_ref()?;
        let (value, fresh, expires_at_ms) = disk.lookup_with_expiry(key)?;
        // Sisa umur dari disk dipertahankan supaya memory & disk kedaluwarsa
        // serentak (bukan memory "segar lagi" karena baru dipromosikan).
        self.mem.set_expiring_at_arc(key, expires_at_ms, Arc::clone(&value));
        Some((value, fresh))
    }

    /// Entri segar saja (jalur normal CLI).
    pub fn fresh(&self, key: &str) -> Option<Value> {
        self.lookup(key).and_then(|(v, f)| f.then_some(v))
    }

    pub fn fresh_json<T: for<'de> Deserialize<'de>>(&self, key: &str) -> Option<T> {
        let (value, fresh) = self.lookup_arc(key)?;
        if fresh {
            T::deserialize(value.as_ref()).ok()
        } else {
            None
        }
    }

    /// Entri apa adanya (segar maupun stale).
    pub fn get(&self, key: &str) -> Option<Value> {
        self.lookup(key).map(|(v, _)| v)
    }

    /// Entri apa adanya (segar maupun stale) sebagai `Arc<Value>`.
    pub fn get_arc(&self, key: &str) -> Option<Arc<Value>> {
        self.lookup_arc(key).map(|(v, _)| v)
    }

    /// Write-through memory + disk. Kegagalan disk tidak menggagalkan caller;
    /// dikembalikan sebagai Err agar CLI bisa memunculkan peringatan.
    pub fn set(&self, key: &str, value: Value) -> anyhow::Result<()> {
        if let Some(disk) = &self.disk {
            self.mem.set(key, value.clone());
            disk.set(key, value)
        } else {
            self.mem.set(key, value);
            Ok(())
        }
    }

    pub fn remove(&self, key: &str) -> anyhow::Result<()> {
        self.mem.remove(key);
        match &self.disk {
            Some(d) => d.remove(key),
            None => Ok(()),
        }
    }

    pub fn clear(&self) -> anyhow::Result<()> {
        self.mem.clear();
        if let Some(d) = &self.disk {
            if d.dir().exists() {
                for entry in fs::read_dir(d.dir())? {
                    let path = entry?.path();
                    if path.extension().map(|e| e == "json").unwrap_or(false) {
                        let _ = fs::remove_file(path);
                    }
                }
            }
        }
        Ok(())
    }

    pub fn get_json<T: for<'de> Deserialize<'de>>(&self, key: &str) -> Option<T> {
        self.fresh_json(key)
    }

    pub fn set_json<T: Serialize>(&self, key: &str, value: &T) -> anyhow::Result<()> {
        self.set(key, serde_json::to_value(value)?)
    }

    /// Set dengan TTL khusus per-entri (memory + disk). Dipakai untuk data
    /// yang harus bertahan jauh melewati `DEFAULT_TTL` (mis. mapping handle ->
    /// judul untuk failover lintas-sumber, TTL 30 hari).
    pub fn set_expiring_in(&self, key: &str, ttl: Duration, value: Value) -> anyhow::Result<()> {
        if let Some(disk) = &self.disk {
            self.mem.set_expiring_in(key, ttl, value.clone());
            disk.set_expiring_in(key, ttl, value)
        } else {
            self.mem.set_expiring_in(key, ttl, value);
            Ok(())
        }
    }

    /// Tulis penanda negatif dengan [`NEGATIVE_TTL`] (memory + disk, TTL
    /// pendek — bukan `DEFAULT_TTL`). Nilai apa adanya; hanya KEBERADAAN
    /// entri yang berarti ("tidak ada"). Kegagalan jaringan/429/timeout
    /// tidak boleh lewat sini.
    pub fn set_negative(&self, key: &str, value: Value) -> anyhow::Result<()> {
        self.set_expiring_in(key, NEGATIVE_TTL, value)
    }

    pub fn set_negative_json<T: Serialize>(&self, key: &str, value: &T) -> anyhow::Result<()> {
        self.set_negative(key, serde_json::to_value(value)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    /// Clock uji yang bisa dimajukan: `Clock` menangkap Arc, bukan salinan u64.
    fn test_clock(start: u64) -> (Clock, Arc<AtomicU64>) {
        let cell = Arc::new(AtomicU64::new(start));
        let c = cell.clone();
        (Arc::new(move || c.load(Ordering::SeqCst)), cell)
    }

    #[test]
    fn memory_ttl_expires() {
        let (clock, t) = test_clock(1_000);
        let cache = TtlCache::with_clock(Duration::from_secs(10), clock);
        cache.set("k", json!({"a": 1}));
        assert!(cache.fresh("k").is_some());
        t.store(10_000, Ordering::SeqCst);
        assert!(cache.fresh("k").is_some(), "masih segar");
        t.store(11_002, Ordering::SeqCst); // lewat 10s
        assert!(cache.fresh("k").is_none(), "harus kedaluwarsa");
        assert!(cache.get("k").is_some(), "stale masih bisa dibaca (SWR)");
        assert_eq!(cache.len(), 1);
    }

    #[test]
    fn typed_cache_reads_preserve_expiry_and_counters() {
        let (clock, time) = test_clock(1_000);
        let cache = Cache::memory_with_clock(Duration::from_secs(120), clock);
        cache.set_json("items", &["series"]).unwrap();
        cache.set_negative_json("negative", &"missing").unwrap();

        assert_eq!(
            cache.fresh_json::<Vec<String>>("items"),
            Some(vec!["series".into()])
        );
        assert_eq!(
            cache.fresh_json::<String>("negative").as_deref(),
            Some("missing")
        );
        assert!(cache.fresh_json::<u32>("items").is_none());
        assert!(cache.fresh_json::<String>("absent").is_none());

        time.store(61_000, Ordering::SeqCst);
        assert!(cache.fresh_json::<String>("negative").is_none());
        assert!(!cache.lookup_arc("negative").unwrap().1);
        assert!(cache.fresh_json::<Vec<String>>("items").is_some());
        assert_eq!((cache.stats().hits, cache.stats().misses), (6, 1));
    }

    #[test]
    fn disk_roundtrip_and_expiry() {
        let dir = std::env::temp_dir().join(format!("komik-cache-ut-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let (clock, t) = test_clock(500);
        let cache = DiskCache::with_clock(&dir, Duration::from_secs(60), clock);
        cache.set("a:b", json!([1, 2, 3])).unwrap();
        assert_eq!(cache.fresh("a:b"), Some(json!([1, 2, 3])));
        t.store(60_500, Ordering::SeqCst); // 60s TTL dari 500ms
        assert!(cache.fresh("a:b").is_none());
        assert!(cache.get("a:b").is_some());
        cache.remove("a:b").unwrap();
        assert!(cache.get("a:b").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unified_promotes_disk_to_memory() {
        let dir = std::env::temp_dir().join(format!("komik-cache-ut2-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let cache = Cache::with_disk(Duration::from_secs(60), &dir);
        assert!(cache.has_disk());
        cache.set("x", json!("v")).unwrap();
        // proses baru biasanya memory kosong: hapus memory-nya, disk harus
        // tetap melayani.
        cache.mem.clear();
        assert_eq!(cache.fresh_json::<String>("x").as_deref(), Some("v"));
        let _ = fs::remove_dir_all(&dir);
    }

    /// Arc<Value> cache hit tidak mengkloning pohon JSON.
    #[test]
    fn arc_lookup_mengembalikan_pointer_sama() {
        let cache = Cache::memory(Duration::from_secs(60));
        let payload = serde_json::json!({"items": [1, 2, 3], "nested": {"a": "b"}});
        cache.set("arc-key", payload.clone()).unwrap();
        let a = cache.mem.lookup_arc("arc-key").unwrap().0;
            let b = cache.mem.lookup_arc("arc-key").unwrap().0;
        assert!(Arc::ptr_eq(&a, &b), "cache hit harus memakai Arc yang sama");
        assert_eq!(a.as_ref(), &payload);
    }

    /// Disk lookup mempromosikan entri dengan SATU baca file: setelah promosi,
    /// `expires_at_ms` memory sama persis dengan deadline disk.
    #[test]
    fn unified_promotes_disk_without_second_read() {
        let dir = std::env::temp_dir().join(format!("komik-cache-ut-arc-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let cache = Cache::with_disk(Duration::from_secs(60), &dir);
        cache.set("x", json!({"v": 1})).unwrap();
        cache.mem_clear_for_test();
        let disk_exp = cache.disk_expires_at_for_test("x").unwrap();
        let (v, fresh) = cache.lookup_arc("x").unwrap();
        assert!(fresh);
        assert_eq!(v.as_ref(), &json!({"v": 1}));
        assert_eq!(cache.mem_expires_at_for_test("x"), Some(disk_exp));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sweep_expired_amortized_preserves_fresh_and_grace() {
        let (clock, t) = test_clock(1_000);
        let cache = TtlCache::with_clock(Duration::from_secs(10), clock);
        // Satu entri stale-dalam-grace: TTL 60s pada t=1000, jadi expires
        // 61000 ms, dan masih dalam grace (61000 + 1jam = 3661000 ms).
        cache.set_expiring_in("stale-grace", Duration::from_secs(60), json!("x"));
        // Isi sampai len = 4351 (di bawah 4352 = ambang+step sehingga tidak
        // ada sweep selama pengisian; semua segar). k* expires = 11000 ms.
        for i in 0..4350 {
            cache.set(&format!("k{i}"), json!(i));
        }
        assert_eq!(cache.len(), 4351);
        // Majukan clock ke 3660000 ms: k* (expires 11000, cutoff 3611000)
        // melewati grace => harus terbuang. stale-grace (cutoff 3661000)
        // masih dalam grace => harus tersimpan.
        t.store(3_660_000, Ordering::SeqCst);
        // Insert segar ini membuat len = 4352 (kelipatan 256 di atas ambang)
        // => memicu sweep.
        cache.set("segar", json!("baru"));
        assert_eq!(cache.len(), 2, "sweep harus membuang k*");
        assert!(cache.get("segar").is_some(), "entri segar tidak boleh hilang");
        assert!(cache.get("stale-grace").is_some(), "stale-dalam-grace tidak boleh hilang");
        assert!(cache.get("k0").is_none(), "stale melewati grace harus terbuang");
    }

    // ---------------------------------------------------- LRU hard-cap + stats

    /// Promosi LRU: kunci yang BARU dibaca (`lookup`) selamat dari eviction,
    /// kunci yang paling lama tidak disentuh yang diusir.
    #[test]
    fn lru_promosi_akses_selamat_dari_evict() {
        let (clock, _t) = test_clock(1_000);
        let cache =
            TtlCache::with_clock(Duration::from_secs(10), clock).with_max_entries(3);
        cache.set("a", json!(1));
        cache.set("b", json!(2));
        cache.set("c", json!(3));
        // Baca "a": seq-nya paling baru -> "b" kini paling tua.
        assert_eq!(cache.lookup("a"), Some((json!(1), true)));
        cache.set("d", json!(4)); // len 4 > 3 -> evict seq terkecil = "b"
        assert_eq!(cache.stats().evictions, 1);
        assert_eq!(cache.len(), 3);
        assert!(cache.get("b").is_none(), "kunci terlama tak dibaca harus diusir");
        assert!(cache.get("a").is_some(), "kunci baru dibaca harus selamat");
        assert!(cache.get("c").is_some());
        assert!(cache.get("d").is_some());
    }

    /// Jumlah eviction terhitung persis: 4 insert pada cap 2 = 2 eviction,
    /// penyintas = 2 kunci terakhir di-set.
    #[test]
    fn eviction_count_saat_melewati_cap() {
        let (clock, _t) = test_clock(1_000);
        let cache =
            TtlCache::with_clock(Duration::from_secs(10), clock).with_max_entries(2);
        for i in 0..4 {
            cache.set(&format!("k{i}"), json!(i));
        }
        let s = cache.stats();
        assert_eq!(s.evictions, 2, "4 masuk, cap 2 -> 2 diusir");
        assert_eq!(s.len, 2);
        assert!(cache.get("k2").is_some());
        assert!(cache.get("k3").is_some());
        assert!(cache.get("k0").is_none());
        assert!(cache.get("k1").is_none());
    }

    /// Urutan bersih-dulu: entri kedaluwarsa melewati grace DIBERSIHKAN dulu,
    /// jadi entri segar tidak ikut diusir (evictions tetap 0).
    #[test]
    fn kedaluwarsa_dibersihkan_dulu_sebelum_evict() {
        let (clock, t) = test_clock(1_000);
        let cache =
            TtlCache::with_clock(Duration::from_secs(10), clock).with_max_entries(3);
        // "exp": TTL 60s, kedaluwarsa di 61000; grace habis di 3_661_000.
        // k* pakai TTL panjang supaya tetap segar di waktu maju.
        let lama = Duration::from_secs(2_592_000); // 30 hari
        cache.set_expiring_in("exp", Duration::from_secs(60), json!("x"));
        cache.set_expiring_in("k1", lama, json!(1));
        cache.set_expiring_in("k2", lama, json!(2)); // len 3 = cap
        // Majukan melewati grace: "exp" kedaluwarsa-lebih-grace, k* segar.
        t.store(3_662_000, Ordering::SeqCst);
        // len 4 > 3 -> retain membuang "exp" DULU; tanpa itu "k1" yang jadi
        // korban LRU.
        cache.set_expiring_in("k3", lama, json!(3));
        let s = cache.stats();
        assert_eq!(s.evictions, 0, "bersih-bersih kedaluwarsa bukan eviction");
        assert_eq!(s.len, 3);
        assert!(cache.get("k1").is_some(), "entri segar tidak boleh ikut terbuang");
        assert!(cache.get("k2").is_some());
        assert!(cache.get("k3").is_some());
        assert!(cache.get("exp").is_none(), "kedaluwarsa melewati grace harus hilang");
    }

    /// Statistik hit/miss: hit = kunci ada (segar ATAU stale), miss = absen.
    #[test]
    fn statistik_hit_miss() {
        let (clock, t) = test_clock(1_000);
        let cache = TtlCache::with_clock(Duration::from_secs(10), clock);
        cache.set("a", json!(1));
        cache.lookup("a"); // hit
        cache.fresh("a"); // hit
        cache.get("tidak-ada"); // miss
        let s = cache.stats();
        assert_eq!(s.hits, 2);
        assert_eq!(s.misses, 1);
        assert_eq!(s.evictions, 0);
        assert_eq!(s.len, 1);
        // Stale masih hit (stale-while-revalidate melayani).
        t.store(11_002, Ordering::SeqCst);
        assert!(cache.get("a").is_some());
        assert_eq!(cache.stats().hits, 3);
        assert_eq!(cache.stats().misses, 1);
    }

    /// Tanpa builder, perilaku lama 100%: tanpa batas, tanpa eviction — juga
    /// membuktikan sweep amortisasi tidak menghilangkan entri segar saat
    /// melewati `SWEEP_THRESHOLD`.
    #[test]
    fn tanpa_cap_backward_compatible() {
        let (clock, _t) = test_clock(1_000);
        let cache = TtlCache::with_clock(Duration::from_secs(10), clock);
        for i in 0..4400 {
            cache.set(&format!("k{i}"), json!(i));
        }
        assert_eq!(cache.len(), 4400);
        assert_eq!(cache.stats().evictions, 0);
        assert!(cache.get("k0").is_some());
    }

    /// Builder `Cache::with_max_entries` meneruskan cap ke tier memory dan
    /// `Cache::stats()` mendelegasikan statistiknya.
    #[test]
    fn cache_wrapper_cap_dan_stats() {
        let cache = Cache::memory(Duration::from_secs(10)).with_max_entries(2);
        cache.set("x", json!(1)).unwrap();
        cache.set("y", json!(2)).unwrap();
        cache.set("z", json!(3)).unwrap();
        let s = cache.stats();
        assert_eq!(s.len, 2);
        assert_eq!(s.evictions, 1);
        assert_eq!(s.hits, 0);
        assert_eq!(s.misses, 0);
        cache.get("x"); // miss (terevict) — tercatat di stats wrapper
        assert_eq!(cache.stats().misses, 1);
    }
}
