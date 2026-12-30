//! Signed release metadata and staging verification for PageMaster Studio.
//!
//! No network calls, downloads, or automatic installs exist in this module.
//! Signature verification uses the Windows OS CNG (`bcrypt.dll`) provider for
//! ECDSA P-256 + SHA-256 (IEEE P1363 `r||s` 64-byte signatures) with zero
//! additional Cargo dependencies.
//!
//! When compiled without a valid `PAGEMASTER_UPDATE_PUBKEY_P256` (128 hex
//! chars, `X||Y`), [`verify_configured_manifest_envelope`] and
//! [`parse_and_validate_manifest_envelope`] fail closed (`PermissionDenied`).

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    cmp::Ordering,
    fmt, fs,
    io::{self, Read},
    path::Path,
};

pub const APP_ID: &str = "com.pagemaster.studio";
pub const LEGACY_INNO_APP_ID: &str = "PageMaster.Studio.V1.Private.R53.x64";
pub const LEGACY_INNO_UNINSTALL_KEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Uninstall\PageMaster.Studio.V1.Private.R53.x64_is1";
pub const PRODUCT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const MANIFEST_SCHEMA: u8 = 1;
pub const INSTALLER_PROTOCOL: u8 = 1;
pub const PLATFORM: &str = "windows-x64";
pub const MAX_MANIFEST: u64 = 65_536;
pub const MAX_ARTIFACT: u64 = 512 * 1024 * 1024;
pub const MAX_NOTES_BYTES: usize = 10_000;
pub const MAX_URL_BYTES: usize = 2048;

pub const SIGNATURE_ALG: &str = "ecdsa-p256-sha256-cng";
pub const PUBKEY_P256_BYTES: usize = 64;
pub const SIGNATURE_BYTES: usize = 64;
pub const SHA256_BYTES: usize = 32;
pub const BCRYPT_ECDSA_PUBLIC_P256_MAGIC: u32 = 0x3153_4345; // "ECS1"

pub const SIGNATURE_VERIFIER_STATUS_CONFIGURED: &str = "windows-cng-ecdsa-p256-sha256";
pub const SIGNATURE_VERIFIER_STATUS_UNCONFIGURED: &str =
    "unconfigured-awaiting-compile-time-ecdsa-p256-pubkey";
pub const SIGNATURE_VERIFIER_STATUS: &str = SIGNATURE_VERIFIER_STATUS_UNCONFIGURED;

const STATUS_SUCCESS: i32 = 0;
const STATUS_INVALID_SIGNATURE: i32 = 0xC000_A000u32 as i32;

fn bad(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}

fn unconfigured_err() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "ECDSA P-256 signature verifier is not configured; refusing unverified release manifest",
    )
}

pub fn parse_p256_pubkey_hex(pubkey_hex: &str) -> io::Result<[u8; PUBKEY_P256_BYTES]> {
    let raw = hex(pubkey_hex, PUBKEY_P256_BYTES)?;
    if raw.iter().all(|&b| b == 0) {
        return Err(bad("Invalid ECDSA P-256 public key (all zeros)"));
    }
    raw.try_into()
        .map_err(|_| bad("Invalid ECDSA P-256 public key length"))
}

pub fn configured_pubkey_hex() -> Option<&'static str> {
    option_env!("PAGEMASTER_UPDATE_PUBKEY_P256")
        .map(str::trim)
        .filter(|s| !s.is_empty() && parse_p256_pubkey_hex(s).is_ok())
}

#[cfg(windows)]
mod cng {
    use super::{
        BCRYPT_ECDSA_PUBLIC_P256_MAGIC, PUBKEY_P256_BYTES, SHA256_BYTES, SIGNATURE_BYTES,
        STATUS_INVALID_SIGNATURE, STATUS_SUCCESS,
    };
    use sha2::{Digest, Sha256};
    use std::{ffi::c_void, io, ptr};

    const BCRYPT_ECDSA_P256_ALGORITHM: &[u16] = &[
        b'E' as u16, b'C' as u16, b'D' as u16, b'S' as u16, b'A' as u16, b'_' as u16,
        b'P' as u16, b'2' as u16, b'5' as u16, b'6' as u16, 0,
    ];
    const BCRYPT_ECCPUBLIC_BLOB: &[u16] = &[
        b'E' as u16, b'C' as u16, b'C' as u16, b'P' as u16, b'U' as u16, b'B' as u16,
        b'L' as u16, b'I' as u16, b'C' as u16, b'B' as u16, b'L' as u16, b'O' as u16,
        b'B' as u16, 0,
    ];

    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptOpenAlgorithmProvider(
            ph_algorithm: *mut *mut c_void,
            psz_alg_id: *const u16,
            psz_implementation: *const u16,
            dw_flags: u32,
        ) -> i32;
        fn BCryptCloseAlgorithmProvider(h_algorithm: *mut c_void, dw_flags: u32) -> i32;
        fn BCryptImportKeyPair(
            h_algorithm: *mut c_void,
            h_import_key: *mut c_void,
            psz_blob_type: *const u16,
            ph_key: *mut *mut c_void,
            pb_input: *const u8,
            cb_input: u32,
            dw_flags: u32,
        ) -> i32;
        fn BCryptDestroyKey(h_key: *mut c_void) -> i32;
        fn BCryptVerifySignature(
            h_key: *mut c_void,
            p_padding_info: *const c_void,
            pb_hash: *const u8,
            cb_hash: u32,
            pb_signature: *const u8,
            cb_signature: u32,
            dw_flags: u32,
        ) -> i32;
    }

    pub(crate) struct AlgHandle(*mut c_void);

    impl AlgHandle {
        pub(crate) fn open_ecdsa_p256() -> io::Result<Self> {
            let mut handle: *mut c_void = ptr::null_mut();
            // SAFETY: BCRYPT_ECDSA_P256_ALGORITHM is null-terminated UTF-16 and handle is valid out-ptr.
            let status = unsafe {
                BCryptOpenAlgorithmProvider(
                    &mut handle,
                    BCRYPT_ECDSA_P256_ALGORITHM.as_ptr(),
                    ptr::null(),
                    0,
                )
            };
            if status != STATUS_SUCCESS || handle.is_null() {
                return Err(ntstatus_err("BCryptOpenAlgorithmProvider", status));
            }
            Ok(Self(handle))
        }

        pub(crate) fn as_raw(&self) -> *mut c_void {
            self.0
        }
    }

    impl Drop for AlgHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: self.0 was returned by BCryptOpenAlgorithmProvider and is closed once.
                unsafe {
                    let _ = BCryptCloseAlgorithmProvider(self.0, 0);
                }
                self.0 = ptr::null_mut();
            }
        }
    }

    pub(crate) struct KeyHandle(*mut c_void);

    impl KeyHandle {
        pub(crate) fn import_ecdsa_p256_public(
            alg: &AlgHandle,
            pubkey_xy: &[u8; PUBKEY_P256_BYTES],
        ) -> io::Result<Self> {
            let mut blob = [0u8; 8 + PUBKEY_P256_BYTES];
            blob[0..4].copy_from_slice(&BCRYPT_ECDSA_PUBLIC_P256_MAGIC.to_le_bytes());
            blob[4..8].copy_from_slice(&((PUBKEY_P256_BYTES / 2) as u32).to_le_bytes());
            blob[8..].copy_from_slice(pubkey_xy);

            let mut key: *mut c_void = ptr::null_mut();
            // SAFETY: alg is open, BCRYPT_ECCPUBLIC_BLOB is null-terminated UTF-16, blob has exact size.
            let status = unsafe {
                BCryptImportKeyPair(
                    alg.as_raw(),
                    ptr::null_mut(),
                    BCRYPT_ECCPUBLIC_BLOB.as_ptr(),
                    &mut key,
                    blob.as_ptr(),
                    blob.len() as u32,
                    0,
                )
            };
            if status != STATUS_SUCCESS || key.is_null() {
                return Err(ntstatus_err("BCryptImportKeyPair", status));
            }
            Ok(Self(key))
        }

        #[cfg(test)]
        pub(crate) fn from_raw(handle: *mut c_void) -> Self {
            Self(handle)
        }

        pub(crate) fn as_raw(&self) -> *mut c_void {
            self.0
        }
    }

    impl Drop for KeyHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: self.0 was returned by BCryptImportKeyPair/BCryptGenerateKeyPair and is destroyed once.
                unsafe {
                    let _ = BCryptDestroyKey(self.0);
                }
                self.0 = ptr::null_mut();
            }
        }
    }

    pub(crate) fn ntstatus_err(op: &str, status: i32) -> io::Error {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{op} failed with NTSTATUS 0x{:08x}", status as u32),
        )
    }

    pub(crate) fn sha256_digest(message: &[u8]) -> [u8; SHA256_BYTES] {
        let mut hasher = Sha256::new();
        hasher.update(message);
        let raw = hasher.finalize();
        let mut out = [0u8; SHA256_BYTES];
        out.copy_from_slice(raw.as_ref());
        out
    }

    pub fn verify_ecdsa_p256_sha256_cng(
        pubkey_xy: &[u8; PUBKEY_P256_BYTES],
        message: &[u8],
        sig_r_s: &[u8; SIGNATURE_BYTES],
    ) -> io::Result<bool> {
        let alg = AlgHandle::open_ecdsa_p256()?;
        let key = KeyHandle::import_ecdsa_p256_public(&alg, pubkey_xy)?;
        let digest = sha256_digest(message);
        // SAFETY: key is a valid ECDSA_P256 public key handle, digest is 32 bytes, sig_r_s is 64 bytes.
        let status = unsafe {
            BCryptVerifySignature(
                key.as_raw(),
                ptr::null(),
                digest.as_ptr(),
                digest.len() as u32,
                sig_r_s.as_ptr(),
                sig_r_s.len() as u32,
                0,
            )
        };
        match status {
            STATUS_SUCCESS => Ok(true),
            STATUS_INVALID_SIGNATURE => Ok(false),
            other => Err(ntstatus_err("BCryptVerifySignature", other)),
        }
    }

    #[cfg(test)]
    pub(crate) mod test_support {
        use super::{
            AlgHandle, BCRYPT_ECCPUBLIC_BLOB, KeyHandle, PUBKEY_P256_BYTES, SIGNATURE_BYTES,
            STATUS_SUCCESS, ntstatus_err, sha256_digest,
        };
        use std::{ffi::c_void, io, ptr};

        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenerateKeyPair(
                h_algorithm: *mut c_void,
                ph_key: *mut *mut c_void,
                dw_length: u32,
                dw_flags: u32,
            ) -> i32;
            fn BCryptFinalizeKeyPair(h_key: *mut c_void, dw_flags: u32) -> i32;
            fn BCryptExportKey(
                h_key: *mut c_void,
                h_export_key: *mut c_void,
                psz_blob_type: *const u16,
                pb_output: *mut u8,
                cb_output: u32,
                pcb_result: *mut u32,
                dw_flags: u32,
            ) -> i32;
            fn BCryptSignHash(
                h_key: *mut c_void,
                p_padding_info: *const c_void,
                pb_input: *const u8,
                cb_input: u32,
                pb_output: *mut u8,
                cb_output: u32,
                pcb_result: *mut u32,
                dw_flags: u32,
            ) -> i32;
        }

        pub(crate) fn generate_p256_keypair() -> io::Result<(KeyHandle, [u8; PUBKEY_P256_BYTES])> {
            let alg = AlgHandle::open_ecdsa_p256()?;
            let mut raw_key: *mut c_void = ptr::null_mut();
            // SAFETY: alg is open ECDSA_P256 provider, key length 256 is valid.
            let gen_status = unsafe { BCryptGenerateKeyPair(alg.as_raw(), &mut raw_key, 256, 0) };
            if gen_status != STATUS_SUCCESS || raw_key.is_null() {
                return Err(ntstatus_err("BCryptGenerateKeyPair", gen_status));
            }
            let key = KeyHandle::from_raw(raw_key);
            // SAFETY: key was created by BCryptGenerateKeyPair.
            let fin_status = unsafe { BCryptFinalizeKeyPair(key.as_raw(), 0) };
            if fin_status != STATUS_SUCCESS {
                return Err(ntstatus_err("BCryptFinalizeKeyPair", fin_status));
            }
            let mut blob = [0u8; 8 + PUBKEY_P256_BYTES];
            let mut written: u32 = 0;
            // SAFETY: key is finalized and blob buffer is 72 bytes (ECCPUBLICBLOB for P-256).
            let exp_status = unsafe {
                BCryptExportKey(
                    key.as_raw(),
                    ptr::null_mut(),
                    BCRYPT_ECCPUBLIC_BLOB.as_ptr(),
                    blob.as_mut_ptr(),
                    blob.len() as u32,
                    &mut written,
                    0,
                )
            };
            if exp_status != STATUS_SUCCESS || written as usize != blob.len() {
                return Err(ntstatus_err("BCryptExportKey", exp_status));
            }
            let mut xy = [0u8; PUBKEY_P256_BYTES];
            xy.copy_from_slice(&blob[8..]);
            Ok((key, xy))
        }

        pub(crate) fn sign_p256_sha256(
            key: &KeyHandle,
            message: &[u8],
        ) -> io::Result<[u8; SIGNATURE_BYTES]> {
            let digest = sha256_digest(message);
            let mut sig = [0u8; SIGNATURE_BYTES];
            let mut written: u32 = 0;
            // SAFETY: key is finalized ECDSA_P256 pair, digest is 32 bytes, sig buffer is 64 bytes.
            let status = unsafe {
                BCryptSignHash(
                    key.as_raw(),
                    ptr::null(),
                    digest.as_ptr(),
                    digest.len() as u32,
                    sig.as_mut_ptr(),
                    sig.len() as u32,
                    &mut written,
                    0,
                )
            };
            if status != STATUS_SUCCESS || written as usize != SIGNATURE_BYTES {
                return Err(ntstatus_err("BCryptSignHash", status));
            }
            Ok(sig)
        }
    }
}

/// Verifies an IEEE P1363 ECDSA P-256 signature over SHA-256(`message`) using Windows CNG (`bcrypt.dll`).
#[cfg(windows)]
pub fn verify_ecdsa_p256_sha256_cng(
    pubkey_xy: &[u8; PUBKEY_P256_BYTES],
    message: &[u8],
    sig_r_s: &[u8; SIGNATURE_BYTES],
) -> io::Result<bool> {
    cng::verify_ecdsa_p256_sha256_cng(pubkey_xy, message, sig_r_s)
}

#[cfg(not(windows))]
pub fn verify_ecdsa_p256_sha256_cng(
    _pubkey_xy: &[u8; PUBKEY_P256_BYTES],
    _message: &[u8],
    _sig_r_s: &[u8; SIGNATURE_BYTES],
) -> io::Result<bool> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Windows CNG ECDSA P-256 signature verification is only supported on Windows",
    ))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreRelease {
    Beta(u32),
    Rc(u32),
}

impl PreRelease {
    fn rank(self) -> (u8, u32) {
        match self {
            Self::Beta(n) => (0, n),
            Self::Rc(n) => (1, n),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Version {
    pub base: [u32; 3],
    pub prerelease: Option<PreRelease>,
}

fn parse_number(s: &str) -> io::Result<u32> {
    if s.is_empty() || (s.len() > 1 && s.starts_with('0')) || !s.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(bad("Invalid version number"));
    }
    s.parse().map_err(|_| bad("Invalid version number"))
}

impl Version {
    /// Strict SemVer parser supporting `MAJOR.MINOR.PATCH`, `-beta.N`, and `-rc.N`.
    pub fn parse(s: &str) -> io::Result<Self> {
        if s.is_empty() || s.contains('+') || s.trim() != s {
            return Err(bad("Unsupported version"));
        }
        let (base_str, prerelease) = if let Some((a, b)) = s.split_once("-beta.") {
            let n = parse_number(b)?;
            if n == 0 {
                return Err(bad("Pre-release tag must be >= 1"));
            }
            (a, Some(PreRelease::Beta(n)))
        } else if let Some((a, b)) = s.split_once("-rc.") {
            let n = parse_number(b)?;
            if n == 0 {
                return Err(bad("Pre-release tag must be >= 1"));
            }
            (a, Some(PreRelease::Rc(n)))
        } else if s.contains('-') {
            return Err(bad("Unsupported pre-release tag"));
        } else {
            (s, None)
        };

        let parts: Vec<u32> = base_str
            .split('.')
            .map(parse_number)
            .collect::<io::Result<_>>()?;
        if parts.len() != 3 {
            return Err(bad("Unsupported version"));
        }
        Ok(Self {
            base: [parts[0], parts[1], parts[2]],
            prerelease,
        })
    }

    pub fn is_prerelease(self) -> bool {
        self.prerelease.is_some()
    }
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.prerelease {
            None => write!(f, "{}.{}.{}", self.base[0], self.base[1], self.base[2]),
            Some(PreRelease::Beta(n)) => {
                write!(f, "{}.{}.{}-beta.{n}", self.base[0], self.base[1], self.base[2])
            }
            Some(PreRelease::Rc(n)) => {
                write!(f, "{}.{}.{}-rc.{n}", self.base[0], self.base[1], self.base[2])
            }
        }
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> Ordering {
        self.base.cmp(&other.base).then_with(|| {
            match (self.prerelease, other.prerelease) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(a), Some(b)) => a.rank().cmp(&b.rank()),
            }
        })
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Channel {
    Stable,
    Beta,
}

impl Channel {
    pub fn parse(raw: &str) -> io::Result<Self> {
        match raw.trim() {
            "stable" => Ok(Self::Stable),
            "beta" => Ok(Self::Beta),
            _ => Err(bad("Unsupported release channel (expected 'stable' or 'beta')")),
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Beta => "beta",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ReleaseIdentity {
    pub app_id: String,
    pub legacy_inno_app_id: String,
    pub product_version: String,
    pub native_build_id: String,
    pub web_build_id: String,
    pub commit: String,
    pub platform: String,
    pub installer_protocol: u8,
    pub manifest_schema: u8,
    pub auto_update_enabled: bool,
    pub signature_verifier_configured: bool,
    pub signature_verifier_status: String,
}

pub fn current_release_identity() -> ReleaseIdentity {
    let has_valid_key = configured_pubkey_hex().is_some();
    let configured = cfg!(windows) && has_valid_key;
    let verifier_status = if configured {
        SIGNATURE_VERIFIER_STATUS_CONFIGURED
    } else if !cfg!(windows) && has_valid_key {
        "unsupported-platform-windows-cng-required"
    } else {
        SIGNATURE_VERIFIER_STATUS_UNCONFIGURED
    };
    ReleaseIdentity {
        app_id: APP_ID.to_string(),
        legacy_inno_app_id: LEGACY_INNO_APP_ID.to_string(),
        product_version: PRODUCT_VERSION.to_string(),
        native_build_id: option_env!("PAGEMASTER_NATIVE_BUILD_ID")
            .unwrap_or("dev-local")
            .to_string(),
        web_build_id: option_env!("PAGEMASTER_WEB_BUILD_ID")
            .unwrap_or("dev-local")
            .to_string(),
        commit: option_env!("PAGEMASTER_COMMIT")
            .unwrap_or("unknown")
            .to_string(),
        platform: PLATFORM.to_string(),
        installer_protocol: INSTALLER_PROTOCOL,
        manifest_schema: MANIFEST_SCHEMA,
        auto_update_enabled: false,
        signature_verifier_configured: configured,
        signature_verifier_status: verifier_status.to_string(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    signature_alg: String,
    manifest: String,
    signature: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReleaseManifest {
    pub schema: u8,
    pub installer_protocol: u8,
    pub app_id: String,
    pub channel: String,
    pub product_version: String,
    pub native_build_id: String,
    pub web_build_id: String,
    pub commit: String,
    pub platform: String,
    pub notes: String,
    pub artifact_url: String,
    pub bytes: u64,
    pub sha256: String,
    pub installed_exe_bytes: u64,
    pub installed_exe_sha256: String,
    pub source_offer_url: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ManifestCheckResult {
    pub schema_valid: bool,
    pub signature_verified: bool,
    pub update_available: bool,
    pub verifier_configured: bool,
    pub verifier_status: String,
    pub manifest: Option<ReleaseManifest>,
    pub reason: String,
}

pub type SigVerifier<'a> = &'a dyn Fn(&[u8], &[u8]) -> bool;

pub fn hex(s: &str, expected_bytes: usize) -> io::Result<Vec<u8>> {
    if s.len() != expected_bytes * 2 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(bad("Invalid hex field"));
    }
    (0..expected_bytes)
        .map(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).map_err(|_| bad("Invalid hex field")))
        .collect()
}

pub fn https(url: &str) -> bool {
    url.len() < MAX_URL_BYTES
        && url.starts_with("https://")
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
        && {
            let authority = url[8..].split('/').next().unwrap_or("");
            !authority.is_empty() && !authority.contains(['@', '\\', '?', '#'])
        }
}

fn valid_id_token(s: &str, min_len: usize, max_len: usize) -> bool {
    s.len() >= min_len
        && s.len() <= max_len
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'+'))
}

fn valid_commit(s: &str) -> bool {
    (7..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn validate_manifest_fields(r: &ReleaseManifest, channel: Channel) -> io::Result<Version> {
    let version = Version::parse(&r.product_version)?;
    if r.schema != MANIFEST_SCHEMA
        || r.installer_protocol != INSTALLER_PROTOCOL
        || r.app_id != APP_ID
        || r.channel != channel.label()
        || r.platform != PLATFORM
        || (channel == Channel::Stable && version.is_prerelease())
        || !valid_id_token(&r.native_build_id, 3, 96)
        || !valid_id_token(&r.web_build_id, 3, 96)
        || !valid_commit(&r.commit)
        || !https(&r.artifact_url)
        || !https(&r.source_offer_url)
        || r.notes.trim().is_empty()
        || r.notes.len() > MAX_NOTES_BYTES
        || r.notes
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
        || r.bytes == 0
        || r.bytes > MAX_ARTIFACT
        || r.installed_exe_bytes == 0
        || r.installed_exe_bytes > MAX_ARTIFACT
    {
        return Err(bad("Invalid release manifest fields"));
    }
    hex(&r.sha256, SHA256_BYTES)?;
    hex(&r.installed_exe_sha256, SHA256_BYTES)?;
    Ok(version)
}

fn parse_envelope(bytes: &[u8]) -> io::Result<(Envelope, [u8; SIGNATURE_BYTES])> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_MANIFEST {
        return Err(bad("Manifest size limit"));
    }
    let env: Envelope = serde_json::from_slice(bytes)?;
    if env.signature_alg != SIGNATURE_ALG {
        return Err(bad("Unsupported signature_alg (expected 'ecdsa-p256-sha256-cng')"));
    }
    let signature: [u8; SIGNATURE_BYTES] = hex(&env.signature, SIGNATURE_BYTES)?
        .try_into()
        .map_err(|_| bad("Invalid signature length"))?;
    Ok((env, signature))
}

fn evaluate_verified_manifest(
    manifest: ReleaseManifest,
    channel: Channel,
    current_version: &str,
    verifier_status: &str,
) -> io::Result<ManifestCheckResult> {
    let candidate = validate_manifest_fields(&manifest, channel)?;
    let current = Version::parse(current_version)?;
    if candidate < current {
        return Err(bad(&format!(
            "Downgrade rejected: manifest version {candidate} is older than current version {current}"
        )));
    }
    let update_available = candidate > current;
    let reason = if update_available {
        format!("Verified update available: {current} -> {candidate}")
    } else {
        format!("Current version {current} is up to date (manifest {candidate})")
    };
    Ok(ManifestCheckResult {
        schema_valid: true,
        signature_verified: true,
        update_available,
        verifier_configured: true,
        verifier_status: verifier_status.to_string(),
        manifest: update_available.then_some(manifest),
        reason,
    })
}

/// Strictly parses, verifies signature, and validates a signed release manifest envelope.
///
/// Fails closed (`PermissionDenied`) when `configured_sig_verifier` is `None`.
/// Rejects downgrades (`candidate < current`).
pub fn parse_and_validate_manifest_envelope(
    bytes: &[u8],
    channel: Channel,
    current_version: &str,
    configured_sig_verifier: Option<SigVerifier<'_>>,
) -> io::Result<ManifestCheckResult> {
    let verifier = configured_sig_verifier.ok_or_else(unconfigured_err)?;
    let (env, signature) = parse_envelope(bytes)?;
    if !verifier(env.manifest.as_bytes(), &signature) {
        return Err(bad("Manifest signature invalid"));
    }
    let manifest: ReleaseManifest = serde_json::from_str(&env.manifest)?;
    evaluate_verified_manifest(manifest, channel, current_version, "configured")
}

/// Strictly verifies a signed release manifest envelope against an explicit 128-hex-char
/// ECDSA P-256 uncompressed public key (`X||Y`) using Windows CNG (`bcrypt.dll`).
pub fn verify_manifest_envelope_with_pubkey_hex(
    bytes: &[u8],
    pubkey_hex: &str,
    channel: Channel,
    current_version: &str,
) -> io::Result<ManifestCheckResult> {
    let pubkey_xy = parse_p256_pubkey_hex(pubkey_hex)?;
    let (env, signature) = parse_envelope(bytes)?;
    let ok = verify_ecdsa_p256_sha256_cng(&pubkey_xy, env.manifest.as_bytes(), &signature)?;
    if !ok {
        return Err(bad("Manifest signature invalid"));
    }
    let manifest: ReleaseManifest = serde_json::from_str(&env.manifest)?;
    evaluate_verified_manifest(
        manifest,
        channel,
        current_version,
        SIGNATURE_VERIFIER_STATUS_CONFIGURED,
    )
}

/// Strictly verifies a signed release manifest envelope against the compile-time
/// `PAGEMASTER_UPDATE_PUBKEY_P256` key using Windows CNG (`bcrypt.dll`).
///
/// Fails closed (`PermissionDenied`) when no valid compile-time public key is configured.
pub fn verify_configured_manifest_envelope(
    bytes: &[u8],
    channel: Channel,
    current_version: &str,
) -> io::Result<ManifestCheckResult> {
    let pubkey_hex = configured_pubkey_hex().ok_or_else(unconfigured_err)?;
    verify_manifest_envelope_with_pubkey_hex(bytes, pubkey_hex, channel, current_version)
}

/// Read-only local structure check used when no public key is configured.
/// Always reports `signature_verified: false`, `update_available: false`, and `manifest: None`.
pub fn inspect_manifest_envelope_unverified(
    bytes: &[u8],
    channel: Channel,
    current_version: &str,
) -> io::Result<ManifestCheckResult> {
    let (env, _sig) = parse_envelope(bytes)?;
    let manifest: ReleaseManifest = serde_json::from_str(&env.manifest)?;
    let _candidate = validate_manifest_fields(&manifest, channel)?;
    let _current = Version::parse(current_version)?;
    Ok(ManifestCheckResult {
        schema_valid: true,
        signature_verified: false,
        update_available: false,
        verifier_configured: false,
        verifier_status: SIGNATURE_VERIFIER_STATUS_UNCONFIGURED.to_string(),
        manifest: None,
        reason: "Manifest envelope and fields match schema, but ECDSA P-256 signature verification key is unconfigured; fail-closed (not eligible for update).".to_string(),
    })
}

fn finish_sha256_hex(hasher: Sha256) -> String {
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub fn sha_file(path: &Path, max: u64) -> io::Result<(u64, String)> {
    let md = fs::symlink_metadata(path)?;
    if !md.is_file() || md.file_type().is_symlink() {
        return Err(bad("Not an ordinary file"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if md.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(bad("Reparse point"));
        }
    }
    if md.len() > max {
        return Err(bad("File too large"));
    }
    let mut file = fs::File::open(path)?.take(max.saturating_add(1));
    let mut hasher = Sha256::new();
    let mut len = 0u64;
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        len = len.saturating_add(n as u64);
        if len > max {
            return Err(bad("File too large"));
        }
        hasher.update(&buf[..n]);
    }
    Ok((len, finish_sha256_hex(hasher)))
}

pub fn verify_artifact(path: &Path, manifest: &ReleaseManifest) -> io::Result<()> {
    let (len, sha) = sha_file(path, manifest.bytes)?;
    if len != manifest.bytes || !sha.eq_ignore_ascii_case(&manifest.sha256) {
        return Err(bad("Installer size or signature-bound digest mismatch"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to_hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn test_manifest(channel: &str, version: &str, artifact: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(artifact);
        let digest = finish_sha256_hex(hasher);
        serde_json::json!({
            "schema": MANIFEST_SCHEMA,
            "installer_protocol": INSTALLER_PROTOCOL,
            "app_id": APP_ID,
            "channel": channel,
            "product_version": version,
            "native_build_id": "pm-native-20261230-01",
            "web_build_id": "pm-web-20261230-01",
            "commit": "b5a8deda9c24783899c2dfcf0db0e6ec6db9b540",
            "platform": PLATFORM,
            "notes": "Synthetic test manifest fixture",
            "artifact_url": "https://example.invalid/PageMasterStudio-Setup.exe",
            "bytes": artifact.len(),
            "sha256": digest,
            "installed_exe_bytes": artifact.len(),
            "installed_exe_sha256": digest,
            "source_offer_url": "https://example.invalid/mpl-source-offer"
        })
        .to_string()
    }

    fn test_envelope(channel: &str, version: &str, artifact: &[u8], tag: u8) -> Vec<u8> {
        let body = test_manifest(channel, version, artifact);
        let sig = to_hex(&[tag; SIGNATURE_BYTES]);
        serde_json::to_vec(&serde_json::json!({
            "signature_alg": SIGNATURE_ALG,
            "manifest": body,
            "signature": sig
        }))
        .unwrap()
    }

    #[test]
    fn version_parse_and_order_covers_beta_rc_and_release() {
        let b9 = Version::parse("0.1.0-beta.9").unwrap();
        let b10 = Version::parse("0.1.0-beta.10").unwrap();
        let rc1 = Version::parse("0.1.0-rc.1").unwrap();
        let rc2 = Version::parse("0.1.0-rc.2").unwrap();
        let rel = Version::parse("0.1.0").unwrap();
        let next = Version::parse("0.2.0-beta.1").unwrap();

        assert!(b9 < b10);
        assert!(b10 < rc1);
        assert!(rc1 < rc2);
        assert!(rc2 < rel);
        assert!(rel < next);
        assert_eq!(rc1.to_string(), "0.1.0-rc.1");
        assert_eq!(b10.to_string(), "0.1.0-beta.10");
        assert_eq!(rel.to_string(), "0.1.0");
    }

    #[test]
    fn malformed_versions_and_urls_fail() {
        for v in [
            "",
            "1.0",
            "01.0.0",
            "1.0.0-beta.0",
            "1.0.0-rc.0",
            "1.0.0-alpha.1",
            "1.0.0-beta.x",
            "1.0.0+meta",
            " 1.0.0",
        ] {
            assert!(Version::parse(v).is_err(), "expected {v:?} to fail");
        }
        for u in [
            "http://example.invalid/a.exe",
            "https://",
            "https://a@b/x",
            "https://a\\b/x",
            "https://a b/x",
            "https://example.invalid/\nx",
        ] {
            assert!(!https(u), "expected {u:?} to be rejected");
        }
        assert!(https("https://example.invalid/releases/v0.1.0/setup.exe"));
    }

    #[test]
    fn unconfigured_signature_verifier_fails_closed() {
        let env = test_envelope("stable", "0.2.0", b"fixture", 0xaa);
        let err = parse_and_validate_manifest_envelope(&env, Channel::Stable, "0.1.0", None)
            .expect_err("must fail closed without verifier");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);

        if configured_pubkey_hex().is_none() {
            let err2 = verify_configured_manifest_envelope(&env, Channel::Stable, "0.1.0")
                .expect_err("must fail closed without compile-time pubkey");
            assert_eq!(err2.kind(), io::ErrorKind::PermissionDenied);
        }
    }

    #[test]
    fn configured_verifier_checks_signature_channel_and_monotonicity() {
        let env_beta = test_envelope("beta", "0.1.0-rc.1", b"fixture", 0x55);
        let accept = |msg: &[u8], sig: &[u8]| !msg.is_empty() && sig == [0x55; SIGNATURE_BYTES];
        let reject = |_msg: &[u8], _sig: &[u8]| false;

        let ok = parse_and_validate_manifest_envelope(
            &env_beta,
            Channel::Beta,
            "0.1.0-beta.2",
            Some(&accept),
        )
        .unwrap();
        assert!(ok.schema_valid);
        assert!(ok.signature_verified);
        assert!(ok.verifier_configured);
        assert!(ok.update_available);
        assert!(ok.manifest.is_some());

        let up_to_date = parse_and_validate_manifest_envelope(
            &env_beta,
            Channel::Beta,
            "0.1.0-rc.1",
            Some(&accept),
        )
        .unwrap();
        assert!(up_to_date.signature_verified);
        assert!(!up_to_date.update_available);
        assert!(up_to_date.manifest.is_none());

        assert!(
            parse_and_validate_manifest_envelope(
                &env_beta,
                Channel::Beta,
                "0.1.0",
                Some(&accept)
            )
            .is_err(),
            "downgrade must be rejected"
        );

        assert!(
            parse_and_validate_manifest_envelope(
                &env_beta,
                Channel::Beta,
                "0.1.0-beta.2",
                Some(&reject)
            )
            .is_err()
        );
        assert!(
            parse_and_validate_manifest_envelope(
                &env_beta,
                Channel::Stable,
                "0.1.0-beta.2",
                Some(&accept)
            )
            .is_err()
        );

        let stable_with_rc = test_envelope("stable", "0.1.0-rc.1", b"fixture", 0x55);
        assert!(
            parse_and_validate_manifest_envelope(
                &stable_with_rc,
                Channel::Stable,
                "0.1.0-beta.1",
                Some(&accept)
            )
            .is_err()
        );
    }

    #[test]
    fn inspect_unverified_never_claims_verified_or_exposes_manifest() {
        let env = test_envelope("stable", "0.2.0", b"fixture", 0x11);
        let res = inspect_manifest_envelope_unverified(&env, Channel::Stable, "0.1.0").unwrap();
        assert!(res.schema_valid);
        assert!(!res.signature_verified);
        assert!(!res.update_available);
        assert!(!res.verifier_configured);
        assert!(res.manifest.is_none());
        assert_eq!(res.verifier_status, SIGNATURE_VERIFIER_STATUS_UNCONFIGURED);
    }

    #[test]
    fn manifest_size_unknown_field_and_bad_alg_rejected() {
        let oversized = vec![b' '; (MAX_MANIFEST as usize) + 1];
        assert!(
            inspect_manifest_envelope_unverified(&oversized, Channel::Stable, "0.1.0").is_err()
        );
        let unknown = serde_json::to_vec(&serde_json::json!({
            "signature_alg": SIGNATURE_ALG,
            "manifest": "{}",
            "signature": "",
            "extra": true
        }))
        .unwrap();
        assert!(inspect_manifest_envelope_unverified(&unknown, Channel::Stable, "0.1.0").is_err());

        let bad_alg = serde_json::to_vec(&serde_json::json!({
            "signature_alg": "ed25519",
            "manifest": test_manifest("stable", "0.2.0", b"fixture"),
            "signature": to_hex(&[0x11; SIGNATURE_BYTES])
        }))
        .unwrap();
        assert!(inspect_manifest_envelope_unverified(&bad_alg, Channel::Stable, "0.1.0").is_err());
    }

    #[test]
    fn artifact_sha_and_tamper_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let artifact = dir.path().join("setup.exe");
        let payload = b"synthetic-installer-payload";
        fs::write(&artifact, payload).unwrap();

        let env = test_envelope("stable", "0.2.0", payload, 0x33);
        let accept = |_msg: &[u8], _sig: &[u8]| true;
        let res = parse_and_validate_manifest_envelope(
            &env,
            Channel::Stable,
            "0.1.0",
            Some(&accept),
        )
        .unwrap();
        let manifest = res.manifest.unwrap();
        verify_artifact(&artifact, &manifest).unwrap();

        fs::write(&artifact, b"tampered-installer-payload!").unwrap();
        assert!(verify_artifact(&artifact, &manifest).is_err());
    }

    #[test]
    fn release_identity_has_no_auto_update_and_reflects_config() {
        let id = current_release_identity();
        assert_eq!(id.app_id, APP_ID);
        assert_eq!(id.legacy_inno_app_id, LEGACY_INNO_APP_ID);
        assert_eq!(id.platform, PLATFORM);
        assert!(!id.auto_update_enabled);
        let expect_configured = cfg!(windows) && configured_pubkey_hex().is_some();
        assert_eq!(id.signature_verifier_configured, expect_configured);
        if expect_configured {
            assert_eq!(
                id.signature_verifier_status,
                SIGNATURE_VERIFIER_STATUS_CONFIGURED
            );
        } else {
            assert_eq!(
                id.signature_verifier_status,
                SIGNATURE_VERIFIER_STATUS_UNCONFIGURED
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn cng_ecdsa_p256_roundtrip_and_negative_cases() {
        let (key_a, pub_a) = cng::test_support::generate_p256_keypair().unwrap();
        let (_key_b, pub_b) = cng::test_support::generate_p256_keypair().unwrap();
        let pub_a_hex = to_hex(&pub_a);
        let pub_b_hex = to_hex(&pub_b);

        let body = test_manifest("stable", "0.2.0", b"cng-test-installer");
        let sig = cng::test_support::sign_p256_sha256(&key_a, body.as_bytes()).unwrap();
        assert!(verify_ecdsa_p256_sha256_cng(&pub_a, body.as_bytes(), &sig).unwrap());

        let env = serde_json::to_vec(&serde_json::json!({
            "signature_alg": SIGNATURE_ALG,
            "manifest": body,
            "signature": to_hex(&sig)
        }))
        .unwrap();

        // 1. Valid verify
        let ok = verify_manifest_envelope_with_pubkey_hex(
            &env,
            &pub_a_hex,
            Channel::Stable,
            "0.1.0",
        )
        .unwrap();
        assert!(ok.schema_valid);
        assert!(ok.signature_verified);
        assert!(ok.verifier_configured);
        assert!(ok.update_available);
        assert_eq!(ok.verifier_status, SIGNATURE_VERIFIER_STATUS_CONFIGURED);

        // 2. Tampered manifest rejected
        let tampered_body = body.replace("0.2.0", "0.3.0");
        let tampered_env = serde_json::to_vec(&serde_json::json!({
            "signature_alg": SIGNATURE_ALG,
            "manifest": tampered_body,
            "signature": to_hex(&sig)
        }))
        .unwrap();
        assert!(
            verify_manifest_envelope_with_pubkey_hex(
                &tampered_env,
                &pub_a_hex,
                Channel::Stable,
                "0.1.0"
            )
            .is_err()
        );

        // 3. Tampered signature rejected
        let mut bad_sig = sig;
        bad_sig[0] ^= 0x01;
        assert!(!verify_ecdsa_p256_sha256_cng(&pub_a, body.as_bytes(), &bad_sig).unwrap());
        let bad_sig_env = serde_json::to_vec(&serde_json::json!({
            "signature_alg": SIGNATURE_ALG,
            "manifest": body,
            "signature": to_hex(&bad_sig)
        }))
        .unwrap();
        assert!(
            verify_manifest_envelope_with_pubkey_hex(
                &bad_sig_env,
                &pub_a_hex,
                Channel::Stable,
                "0.1.0"
            )
            .is_err()
        );

        // 4. Wrong key rejected
        assert!(!verify_ecdsa_p256_sha256_cng(&pub_b, body.as_bytes(), &sig).unwrap());
        assert!(
            verify_manifest_envelope_with_pubkey_hex(
                &env,
                &pub_b_hex,
                Channel::Stable,
                "0.1.0"
            )
            .is_err()
        );

        // 5. Channel mismatch rejected
        assert!(
            verify_manifest_envelope_with_pubkey_hex(
                &env,
                &pub_a_hex,
                Channel::Beta,
                "0.1.0"
            )
            .is_err()
        );

        // 6. Downgrade rejected
        assert!(
            verify_manifest_envelope_with_pubkey_hex(
                &env,
                &pub_a_hex,
                Channel::Stable,
                "0.2.1"
            )
            .is_err()
        );

        // 7. Bad signature_alg rejected
        let bad_alg_env = serde_json::to_vec(&serde_json::json!({
            "signature_alg": "rs256",
            "manifest": body,
            "signature": to_hex(&sig)
        }))
        .unwrap();
        assert!(
            verify_manifest_envelope_with_pubkey_hex(
                &bad_alg_env,
                &pub_a_hex,
                Channel::Stable,
                "0.1.0"
            )
            .is_err()
        );
    }
}
