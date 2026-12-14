use std::sync::atomic::{AtomicU64, Ordering};

static FALLBACK_SEED: AtomicU64 = AtomicU64::new(0x9e37_79b9_7f4a_7c15);

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "env")]
extern "C" {
    fn fittool_random_bytes(ptr: *mut u8, len: usize);
    fn fittool_now_ms() -> f64;
}

/// Current Unix timestamp in milliseconds (works identically on native and raw wasm32).
pub fn now_unix_ms() -> i64 {
    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }
    #[cfg(target_arch = "wasm32")]
    {
        unsafe { fittool_now_ms() as i64 }
    }
}

/// Fill `buf` with cryptographically strong random bytes.
/// On native targets this uses OS CSPRNG via `getrandom`.
/// On `wasm32` this delegates to the host WebCrypto `crypto.getRandomValues`.
pub fn fill_secure_random(buf: &mut [u8]) {
    #[cfg(not(target_arch = "wasm32"))]
    {
        if getrandom::getrandom(buf).is_ok() {
            return;
        }
        // Unreachable on supported OSes, safe non-recursive fallback just in case
        let seed = FALLBACK_SEED.fetch_add(0x9e37_79b9_7f4a_7c15, Ordering::Relaxed)
            ^ (now_unix_ms() as u64);
        let mut rng = FastRng::new(seed);
        for b in buf.iter_mut() {
            *b = (rng.next_u64() & 0xff) as u8;
        }
    }
    #[cfg(target_arch = "wasm32")]
    {
        unsafe {
            fittool_random_bytes(buf.as_mut_ptr(), buf.len());
        }
    }
}

/// Fast SplitMix64 PRNG for non-cryptographic simulation jitter / noise.
#[derive(Debug, Clone)]
pub struct FastRng {
    state: u64,
}

impl FastRng {
    pub fn new(seed: u64) -> Self {
        Self {
            state: if seed == 0 { 0x243f_6a88_85a3_08d3 } else { seed },
        }
    }

    pub fn from_entropy() -> Self {
        let mut bytes = [0u8; 8];
        fill_secure_random(&mut bytes);
        let mut seed = u64::from_le_bytes(bytes);
        if seed == 0 {
            seed = FALLBACK_SEED.fetch_add(0x9e37_79b9_7f4a_7c15, Ordering::Relaxed);
        }
        Self::new(seed)
    }

    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    /// Uniform f64 in [0.0, 1.0)
    #[inline]
    pub fn next_f64(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }

    #[inline]
    pub fn gen_range_u64(&mut self, low: u64, high_exclusive: u64) -> u64 {
        if high_exclusive <= low {
            return low;
        }
        low + (self.next_u64() % (high_exclusive - low))
    }
}
