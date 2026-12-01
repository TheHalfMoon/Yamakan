//! Worker read containment (Windows AppContainer).
//!
//! Every worker runs inside one AppContainer ("Yamakan.MediaWorker") with no
//! capabilities except one of its own: a capability SID derived from a name
//! unique to that worker. An AppContainer process is denied every object
//! whose access list does not name its container, a capability it holds, or
//! ALL APPLICATION PACKAGES, and without network capabilities it cannot open
//! a connection, local or remote. So a worker can read only:
//!   * the executable it runs, from a tools folder granted to the container;
//!   * system files Windows grants to all application packages;
//!   * the files and folders its request names, granted to its own
//!     capability for its lifetime and revoked when it exits.
//! The capability is unique per worker, so concurrent workers cannot read
//! each other's inputs. A grant left by a crash names a capability no later
//! token holds, and the service's start-up tree reset removes it from the
//! workspace.

use super::{last_error, wide, Bool, Handle, SidAndAttributes};
use std::ffi::c_void;
use std::ptr::null_mut;
use std::sync::OnceLock;

pub const PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES: usize = 0x0002_0009;
pub const PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY: usize = 0x0002_000F;
pub const ALL_APPLICATION_PACKAGES_OPT_OUT: u32 = 0x1;
pub const SE_GROUP_ENABLED: u32 = 0x0000_0004;
pub const FILE_GENERIC_READ: u32 = 0x0012_0089;
pub const FILE_GENERIC_EXECUTE: u32 = 0x0012_00A0;
// Read, write, append, attributes and delete (the "Modify" right).
pub const FILE_MODIFY: u32 = 0x0013_01BF;
// Enough to use a folder as the current directory, nothing more.
pub const FILE_TRAVERSE_ONLY: u32 = 0x0010_00A0;
const OBJECT_INHERIT_ACE: u32 = 0x1;
const CONTAINER_INHERIT_ACE: u32 = 0x2;
pub const INHERIT: u32 = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
const SE_FILE_OBJECT: i32 = 1;
const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
const ACL_REVISION: u32 = 2;
const CONTAINER_NAME: &str = "Yamakan.MediaWorker";

#[repr(C)]
pub struct SecurityCapabilities {
    pub app_container_sid: *mut c_void,
    pub capabilities: *mut SidAndAttributes,
    pub capability_count: u32,
    pub reserved: u32,
}

#[link(name = "userenv")]
extern "system" {
    fn CreateAppContainerProfile(
        name: *const u16,
        display: *const u16,
        description: *const u16,
        capabilities: *mut c_void,
        count: u32,
        sid: *mut *mut c_void,
    ) -> i32;
    fn DeriveAppContainerSidFromAppContainerName(name: *const u16, sid: *mut *mut c_void) -> i32;
}

#[link(name = "advapi32")]
extern "system" {
    fn GetLengthSid(sid: *mut c_void) -> u32;
    fn EqualSid(a: *mut c_void, b: *mut c_void) -> Bool;
    fn FreeSid(sid: *mut c_void) -> *mut c_void;
    fn InitializeAcl(acl: *mut c_void, length: u32, revision: u32) -> Bool;
    fn AddAccessAllowedAceEx(acl: *mut c_void, revision: u32, flags: u32, mask: u32, sid: *mut c_void) -> Bool;
    fn GetAce(acl: *mut c_void, index: u32, ace: *mut *mut c_void) -> Bool;
    fn AddAce(acl: *mut c_void, revision: u32, start: u32, list: *mut c_void, length: u32) -> Bool;
    fn GetSecurityInfo(
        handle: Handle,
        kind: i32,
        info: u32,
        owner: *mut *mut c_void,
        group: *mut *mut c_void,
        dacl: *mut *mut c_void,
        sacl: *mut *mut c_void,
        descriptor: *mut *mut c_void,
    ) -> u32;
    fn GetSecurityDescriptorControl(descriptor: *mut c_void, control: *mut u16, revision: *mut u32) -> Bool;
    fn InitializeSecurityDescriptor(descriptor: *mut c_void, revision: u32) -> Bool;
    fn SetSecurityDescriptorDacl(descriptor: *mut c_void, present: Bool, dacl: *mut c_void, defaulted: Bool) -> Bool;
    fn SetSecurityDescriptorControl(descriptor: *mut c_void, mask: u16, bits: u16) -> Bool;
    fn SetKernelObjectSecurity(handle: Handle, info: u32, descriptor: *mut c_void) -> Bool;
}

const SE_DACL_AUTO_INHERITED: u16 = 0x0400;
const SE_DACL_PROTECTED: u16 = 0x1000;

#[link(name = "kernel32")]
extern "system" {
    fn LoadLibraryW(name: *const u16) -> Handle;
    fn GetProcAddress(module: Handle, name: *const u8) -> *mut c_void;
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
    #[link_name = "CreateFileW"]
    fn OpenForAccess(
        name: *const u16,
        access: u32,
        share: u32,
        security: *mut super::SecurityAttributes,
        disposition: u32,
        flags: u32,
        template: Handle,
    ) -> Handle;
    fn CloseHandle(handle: Handle) -> Bool;
    fn GetFileInformationByHandle(handle: Handle, information: *mut FileIdentity) -> Bool;
    #[cfg(test)]
    fn GetFileInformationByHandleEx(handle: Handle, class: u32, information: *mut c_void, size: u32) -> Bool;
    fn CreateMutexW(attributes: *mut c_void, owner: Bool, name: *const u16) -> Handle;
    fn WaitForSingleObject(handle: Handle, milliseconds: u32) -> u32;
    fn ReleaseMutex(handle: Handle) -> Bool;
}

const READ_CONTROL: u32 = 0x0002_0000;
const WRITE_DAC: u32 = 0x0004_0000;
const FILE_SHARE_ALL: u32 = 0x7;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const INVALID_HANDLE: Handle = -1isize as Handle;

/// A SID copied into owned memory (u64-aligned, as SIDs require).
pub struct Sid(Vec<u64>);
impl Sid {
    unsafe fn copy(sid: *mut c_void) -> Sid {
        let length = GetLengthSid(sid) as usize;
        let mut buffer = vec![0u64; length.div_ceil(8)];
        std::ptr::copy_nonoverlapping(sid as *const u8, buffer.as_mut_ptr() as *mut u8, length);
        Sid(buffer)
    }
    pub fn as_ptr(&self) -> *mut c_void {
        self.0.as_ptr() as *mut c_void
    }
}
// SAFETY: plain bytes, never mutated after creation.
unsafe impl Send for Sid {}
unsafe impl Sync for Sid {}

/// The container's SID, created on first use (or derived when the profile
/// already exists). Fails closed: no container, no worker.
pub fn container_sid() -> Result<&'static Sid, String> {
    static SID: OnceLock<Sid> = OnceLock::new();
    if let Some(sid) = SID.get() {
        return Ok(sid);
    }
    // One procd at a time. Launch failures with "file not found" went with
    // several procds creating this profile at once; the mechanism is not known.
    // A failed wait is not kept: the next launch tries again.
    let _held = AccessLock::named("Local\\Yamakan.WorkerProfile", "worker profile lock", 10_000)?;
    unsafe {
        if let Some(sid) = SID.get() {
            return Ok(sid);
        }
        let name = wide(CONTAINER_NAME);
        let display = wide("Yamakan media worker");
        let mut sid: *mut c_void = null_mut();
        let created =
            CreateAppContainerProfile(name.as_ptr(), display.as_ptr(), display.as_ptr(), null_mut(), 0, &mut sid);
        if created != 0 {
            let derived = DeriveAppContainerSidFromAppContainerName(name.as_ptr(), &mut sid);
            if derived != 0 {
                return Err(format!(
                    "AppContainer unavailable (create {created:#x}, derive {derived:#x})"
                ));
            }
        }
        let owned = Sid::copy(sid);
        FreeSid(sid);
        Ok(SID.get_or_init(|| owned))
    }
}

type DeriveCapabilities = unsafe extern "system" fn(
    *const u16,
    *mut *mut *mut c_void,
    *mut u32,
    *mut *mut *mut c_void,
    *mut u32,
) -> Bool;

/// The capability SID for a name (DeriveCapabilitySidsFromName, which has
/// no import library, so it is resolved at run time).
pub fn capability_sid(name: &str) -> Result<Sid, String> {
    unsafe {
        let module = LoadLibraryW(wide("kernelbase.dll").as_ptr());
        if module.is_null() {
            return Err(last_error("LoadLibrary(kernelbase)"));
        }
        let address = GetProcAddress(module, b"DeriveCapabilitySidsFromName\0".as_ptr());
        if address.is_null() {
            return Err(last_error("DeriveCapabilitySidsFromName"));
        }
        let derive: DeriveCapabilities = std::mem::transmute(address);
        let name = wide(name);
        let (mut groups, mut group_count, mut caps, mut cap_count) = (null_mut(), 0u32, null_mut(), 0u32);
        if derive(name.as_ptr(), &mut groups, &mut group_count, &mut caps, &mut cap_count) == 0 || cap_count == 0 {
            return Err(last_error("DeriveCapabilitySidsFromName"));
        }
        let sid = Sid::copy(*caps);
        for i in 0..group_count as usize {
            LocalFree(*groups.add(i));
        }
        for i in 0..cap_count as usize {
            LocalFree(*caps.add(i));
        }
        LocalFree(groups as *mut c_void);
        LocalFree(caps as *mut c_void);
        Ok(sid)
    }
}

/// Rewrites a file's or folder's access list: removes every explicit entry
/// for `sid`, then (when `grant` is given) adds one allowing `mask` with the
/// given inheritance flags after the explicit denies. Entries for other
/// SIDs, their order and the list's protection are kept. It works through
/// an open handle (never following a link), which changes this one object
/// only: unlike SetNamedSecurityInfo it does not walk and re-propagate the
/// folder's whole tree. A folder's new children inherit the grant; existing
/// children do not. (It writes with SetKernelObjectSecurity: the
/// higher-level SetSecurityInfo also walks and re-propagates the tree, which
/// took about 35 s on a user's temporary folder.)
pub fn set_access(path: &str, sid: &Sid, grant: Option<(u32, u32)>) -> Result<(), String> {
    unsafe {
        let name = wide(path);
        let handle = OpenForAccess(
            name.as_ptr(),
            READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
            FILE_SHARE_ALL,
            null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        );
        if handle.is_null() || handle == INVALID_HANDLE {
            return Err(last_error("open for access"));
        }
        struct Close(Handle);
        impl Drop for Close {
            fn drop(&mut self) {
                unsafe { CloseHandle(self.0) };
            }
        }
        let _close = Close(handle);
        // Concurrent read-modify-write cycles on one object (workers sharing a
        // current directory, procds sharing an input file) would drop each
        // other's entries: one at a time, across every thread and procd of
        // this user's session. A process holding an oplock on an object can stall
        // the open above and the write below, neither of which has a timeout, so
        // the lock is per object: such a stall holds up only updates of that same
        // object.
        let _held = AccessLock::acquire(handle)?;
        let mut old: *mut c_void = null_mut();
        let mut descriptor: *mut c_void = null_mut();
        let code = GetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut old,
            null_mut(),
            &mut descriptor,
        );
        if code != 0 {
            return Err(format!("read access: Windows error {code}"));
        }
        let result = (|| {
            if old.is_null() {
                return Err("an object without an access list cannot be contained".to_string());
            }
            let old_size = *((old as *const u8).add(2) as *const u16) as usize;
            let count = *((old as *const u8).add(4) as *const u16) as u32;
            let needed = old_size + 16 + GetLengthSid(sid.as_ptr()) as usize;
            if needed > 65_532 {
                return Err("the access list is too large".into());
            }
            let mut acl = vec![0u64; needed.div_ceil(8)];
            let acl_ptr = acl.as_mut_ptr() as *mut c_void;
            if InitializeAcl(acl_ptr, ((acl.len() * 8) as u32).min(65_532), ACL_REVISION) == 0 {
                return Err(last_error("InitializeAcl"));
            }
            // (ace, type, flags, size, names `sid`)
            let entry = |i: u32| -> Result<(*mut c_void, u8, u8, u32, bool), String> {
                let mut ace: *mut c_void = null_mut();
                if GetAce(old, i, &mut ace) == 0 {
                    return Err(last_error("GetAce"));
                }
                let bytes = ace as *const u8;
                let kind = *bytes;
                // Allowed (0) and denied (1) entries carry their SID at byte 8.
                let named = (kind == 0 || kind == 1) && EqualSid(bytes.add(8) as *mut c_void, sid.as_ptr()) != 0;
                Ok((ace, kind, *bytes.add(1), *(bytes.add(2) as *const u16) as u32, named))
            };
            let explicit_deny = |kind: u8, flags: u8| kind == 1 && flags & 0x10 == 0;
            // Nothing to change means no write, which a shared folder such as
            // the tools folder would otherwise take on every launch.
            let mut named_entries = Vec::new();
            for i in 0..count {
                let (ace, kind, flags, _, named) = entry(i)?;
                if named {
                    named_entries.push((kind, flags, *((ace as *const u8).add(4) as *const u32)));
                }
            }
            let unchanged = match grant {
                Some((flags, mask)) => named_entries == [(0u8, flags as u8, mask)],
                None => named_entries.is_empty(),
            };
            if unchanged {
                return Ok(());
            }
            for i in 0..count {
                let (ace, kind, flags, size, named) = entry(i)?;
                if !named && explicit_deny(kind, flags) && AddAce(acl_ptr, ACL_REVISION, u32::MAX, ace, size) == 0 {
                    return Err(last_error("AddAce"));
                }
            }
            if let Some((flags, mask)) = grant {
                if AddAccessAllowedAceEx(acl_ptr, ACL_REVISION, flags, mask, sid.as_ptr()) == 0 {
                    return Err(last_error("AddAccessAllowedAceEx"));
                }
            }
            // Every other entry, inherited ones included, keeps its place.
            for i in 0..count {
                let (ace, kind, flags, size, named) = entry(i)?;
                if !named && !explicit_deny(kind, flags) && AddAce(acl_ptr, ACL_REVISION, u32::MAX, ace, size) == 0 {
                    return Err(last_error("AddAce"));
                }
            }
            // A descriptor with only the new list, keeping the old list's
            // protected and auto-inherited flags.
            let mut control = 0u16;
            let mut revision = 0u32;
            if GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) == 0 {
                return Err(last_error("GetSecurityDescriptorControl"));
            }
            let mut fresh = [0u64; 8];
            let sd = fresh.as_mut_ptr() as *mut c_void;
            if InitializeSecurityDescriptor(sd, 1) == 0 || SetSecurityDescriptorDacl(sd, 1, acl_ptr, 0) == 0 {
                return Err(last_error("security descriptor"));
            }
            let kept = SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED;
            if SetSecurityDescriptorControl(sd, kept, control & kept) == 0 {
                return Err(last_error("SetSecurityDescriptorControl"));
            }
            if SetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION, sd) == 0 {
                return Err(last_error("set access"));
            }
            Ok(())
        })();
        LocalFree(descriptor);
        result
    }
}

#[repr(C)]
#[derive(Default)]
struct FileIdentity {
    attributes: u32,
    times: [u32; 6],
    volume_serial: u32,
    size: [u32; 2],
    links: u32,
    index_high: u32,
    index_low: u32,
}

// Held across one object's access-list update, named by that object's file
// identity, so the same file under any path shares it. A named mutex is released
// by Windows if its holder dies; the next holder then rereads the list, so an
// abandoned wait is an ordinary acquisition. Not acquiring it refuses the update.
struct AccessLock(Handle);
impl AccessLock {
    fn acquire(object: Handle) -> Result<AccessLock, String> {
        unsafe {
            let mut id = FileIdentity::default();
            if GetFileInformationByHandle(object, &mut id) == 0 {
                return Err(last_error("access list object identity"));
            }
            AccessLock::named(
                &format!(
                    "Local\\Yamakan.WorkerAccessList.{:x}.{:x}.{:x}",
                    id.volume_serial, id.index_high, id.index_low
                ),
                "access list lock",
                30_000,
            )
        }
    }

    fn named(name: &str, label: &str, wait_ms: u32) -> Result<AccessLock, String> {
        const WAIT_OBJECT_0: u32 = 0;
        const WAIT_ABANDONED: u32 = 0x80;
        const WAIT_TIMEOUT: u32 = 258;
        unsafe {
            let name = wide(name);
            let handle = CreateMutexW(null_mut(), 0, name.as_ptr());
            if handle.is_null() {
                return Err(last_error(label));
            }
            match WaitForSingleObject(handle, wait_ms) {
                WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(AccessLock(handle)),
                WAIT_TIMEOUT => {
                    CloseHandle(handle);
                    Err(format!("timed out waiting for the {label}"))
                }
                _ => {
                    let error = last_error(&format!("waiting for the {label}"));
                    CloseHandle(handle);
                    Err(error)
                }
            }
        }
    }
}
impl Drop for AccessLock {
    fn drop(&mut self) {
        unsafe {
            ReleaseMutex(self.0);
            CloseHandle(self.0);
        }
    }
}

/// The tools folder as the disk holds it. It may be a junction (a person may keep
/// %LOCALAPPDATA%'s large folders on another drive). The container's grant is written on the
/// object named, never through a link (set_access), so on a junction it would sit on the junction
/// object and the files in its target would hold none: their DLLs then fail to load in the
/// container (0xC0000135). So the grant goes where the folder really is: the end of every link,
/// as canonicalize resolves it. A folder that is not a link is itself; a link that cannot be
/// resolved, or that ends at a drive's root (a grant there would reach everything new on the
/// drive), is used as it is and keeps the old behaviour.
fn tools_root(link: &std::path::Path) -> std::path::PathBuf {
    let is_link = std::fs::symlink_metadata(link)
        .map(|m| {
            use std::os::windows::fs::MetadataExt;
            m.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
        })
        .unwrap_or(false);
    if !is_link {
        return link.to_path_buf();
    }
    let Ok(real) = std::fs::canonicalize(link) else {
        return link.to_path_buf();
    };
    // canonicalize gives a verbatim path; \\?\X:\... is written plainly, other forms (a volume
    // GUID, a long path) keep the prefix the file APIs need.
    let text = real.to_string_lossy().to_string();
    let plain = match text.strip_prefix(r"\\?\") {
        Some(rest) if rest.len() <= 240 && rest.as_bytes().get(1) == Some(&b':') => rest.to_string(),
        _ => text,
    };
    let resolved = std::path::PathBuf::from(plain);
    let is_drive_root = resolved.parent().is_none()
        || resolved
            .components()
            .filter(|c| matches!(c, std::path::Component::Normal(_)))
            .count()
            == 0;
    if resolved.is_dir() && !is_drive_root {
        resolved
    } else {
        link.to_path_buf()
    }
}

/// The copy of an allowlisted executable that workers run: a Yamakan tools
/// folder (under %LOCALAPPDATA%) that grants the container read and
/// execute. The copy is refreshed when the source's size or modification
/// time changes; a folder per (name, size, time) never changes under a
/// running worker.
pub fn staged_tool(exe: &str) -> Result<String, String> {
    use std::os::windows::fs::MetadataExt;
    let sid = container_sid()?;
    let base = std::env::var("LOCALAPPDATA").map_err(|_| "LOCALAPPDATA is not set")?;
    let link = std::path::Path::new(&base).join("Yamakan").join("worker-tools");
    std::fs::create_dir_all(&link).map_err(|e| format!("tools folder: {e}"))?;
    // Folders are made where the disk holds the tools folder (see tools_root).
    let root = tools_root(&link);
    let root_str = root.to_string_lossy().to_string();
    set_access(&root_str, sid, Some((INHERIT, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE)))?;
    let source = std::path::Path::new(exe);
    // A runtime of many files (Blender: its DLL folders and data beside the exe) is installed
    // into this folder once, where everything inherits the grant above. Its executable runs
    // where it is: copied alone it could not find what it loads. By real path, so a link out
    // of the folder does not count; the folder may be named through its junction or its target.
    let real_roots: Vec<std::path::PathBuf> = [&link, &root]
        .iter()
        .filter_map(|p| std::fs::canonicalize(p).ok())
        .collect();
    if let Ok(real_exe) = std::fs::canonicalize(source) {
        // Only a Blender runtime folder's own blender.exe: every other tool is still copied and
        // byte-checked as before, and the service verifies the Blender tree before each run.
        let in_runtime = real_roots
            .iter()
            .find_map(|real_root| real_exe.strip_prefix(real_root).ok())
            .map(|rest| {
                let parts: Vec<String> = rest
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
                    .collect();
                parts.len() == 2 && parts[0].starts_with("blender-") && parts[1] == "blender.exe"
            })
            .unwrap_or(false);
        if in_runtime {
            return Ok(exe.to_string());
        }
    }
    let meta = std::fs::metadata(source).map_err(|e| format!("executable: {e}"))?;
    let file = source.file_name().ok_or("executable has no name")?;
    let folder = root.join(format!(
        "{}-{}-{}",
        source.file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default(),
        meta.len(),
        meta.last_write_time()
    ));
    let target = folder.join(file);
    // A cached copy can be modified after it was initially verified. Recheck
    // every reuse instead of trusting just source size and modification time.
    // Refuse altered cache entries rather than executing untrusted bytes.
    if target.exists() && !same_bytes(source, &target)? {
        return Err("the staged executable differs from its allowlisted source".into());
    }
    if !target.exists() {
        std::fs::create_dir_all(&folder).map_err(|e| format!("staged tool folder: {e}"))?;
        // A name of its own, so procds staging at once never share a file.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let partial = folder.join(format!("{}.{}.{nanos}.partial", file.to_string_lossy(), std::process::id()));
        std::fs::copy(source, &partial).map_err(|e| format!("copy executable: {e}"))?;
        // The copy must be byte-identical to the allowlisted source.
        if !same_bytes(source, &partial)? {
            let _ = std::fs::remove_file(&partial);
            return Err("the copied executable differs from its source".into());
        }
        if let Err(e) = std::fs::rename(&partial, &target) {
            let _ = std::fs::remove_file(&partial);
            // Another procd published the same copy first.
            if !target.exists() {
                return Err(format!("publish executable: {e}"));
            }
        }
        // R8/Q3 mingw pin: companion DLLs must sit beside the staged exe so
        // the AppContainer loader can resolve them (Windows loads from the
        // executable directory). Copy only *.dll siblings of the source.
        if let Some(src_dir) = source.parent() {
            stage_sibling_dlls(src_dir, &folder)?;
        }
    } else if let Some(src_dir) = source.parent() {
        // Cached exe may predate DLL staging; ensure companions are present.
        stage_sibling_dlls(src_dir, &folder)?;
    }
    grant_staged(&folder, sid)?;
    Ok(target.to_string_lossy().to_string())
}

/// The container may read and run the staged folder and each file in it. A folder inherits the
/// tools folder's grant only when it is made under that grant: one staged before the grant
/// reached where the disk holds it (a junction's target, see tools_root), or moved there from
/// elsewhere, holds none, and its DLLs then fail to load (0xC0000135). Each launch makes sure;
/// an unchanged grant writes nothing.
fn grant_staged(folder: &std::path::Path, sid: &Sid) -> Result<(), String> {
    use std::os::windows::fs::MetadataExt;
    // A staged folder is one procd made: a link in its place (to anywhere) is refused, as the
    // worker's own readable and writable folders are, so no grant can be carried elsewhere.
    let meta = std::fs::symlink_metadata(folder).map_err(|e| format!("staged tool folder: {e}"))?;
    if !meta.is_dir() || meta.file_attributes() & 0x400 != 0 {
        return Err("staged tool folder is a link".into());
    }
    let read_run = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
    set_access(&folder.to_string_lossy(), sid, Some((INHERIT, read_run)))?;
    for entry in std::fs::read_dir(folder).map_err(|e| format!("staged tool folder: {e}"))? {
        let entry = entry.map_err(|e| format!("staged tool folder: {e}"))?;
        let name = entry.file_name().to_string_lossy().to_string();
        // Another procd's copy in flight is renamed or removed under us: it is not ours to grant.
        if name.ends_with(".partial") {
            continue;
        }
        // Only plain files: a link inside is not followed, nor granted.
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        if let Err(e) = set_access(&entry.path().to_string_lossy(), sid, Some((0, read_run))) {
            // A file that went away between the listing and its grant is no longer there to run.
            if entry.path().exists() {
                return Err(e);
            }
        }
    }
    Ok(())
}

/// Copy allowlisted companion DLLs (from `companions.txt` beside the source
/// exe) into the staged tools folder. Without companions.txt, nothing is
/// copied (fully static builds). Never globs arbitrary `*.dll`.
fn stage_sibling_dlls(src_dir: &std::path::Path, dest_dir: &std::path::Path) -> Result<(), String> {
    let list = src_dir.join("companions.txt");
    if !list.exists() {
        return Ok(());
    }
    let text = std::fs::read_to_string(&list).map_err(|e| format!("read companions.txt: {e}"))?;
    for line in text.lines() {
        let name = line.trim();
        if name.is_empty() || name.starts_with('#') {
            continue;
        }
        if !name.to_ascii_lowercase().ends_with(".dll")
            || name.contains('/')
            || name.contains('\\')
            || name.contains("..")
        {
            return Err(format!("invalid companion name: {name}"));
        }
        let path = src_dir.join(name);
        if !path.is_file() {
            return Err(format!("companion DLL missing: {name}"));
        }
        let dest = dest_dir.join(name);
        if dest.exists() {
            if same_bytes(&path, &dest)? {
                continue;
            }
            // Refuse a stale staged DLL the same way we refuse a stale exe.
            return Err(format!(
                "staged companion DLL {name} differs from its allowlisted source"
            ));
        }
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let partial = dest_dir.join(format!("{name}.{}.{nanos}.partial", std::process::id()));
        std::fs::copy(&path, &partial).map_err(|e| format!("copy companion DLL {name}: {e}"))?;
        if !same_bytes(&path, &partial)? {
            let _ = std::fs::remove_file(&partial);
            return Err(format!("companion DLL {name} differs from its source"));
        }
        if let Err(e) = std::fs::rename(&partial, &dest) {
            let _ = std::fs::remove_file(&partial);
            if !(dest.exists() && same_bytes(&path, &dest)?) {
                return Err(format!("publish companion DLL {name}: {e}"));
            }
        }
    }
    Ok(())
}

fn same_bytes(a: &std::path::Path, b: &std::path::Path) -> Result<bool, String> {
    use std::io::Read;
    let mut x = std::fs::File::open(a).map_err(|e| e.to_string())?;
    let mut y = std::fs::File::open(b).map_err(|e| e.to_string())?;
    let (mut p, mut q) = (vec![0u8; 1 << 20], vec![0u8; 1 << 20]);
    loop {
        let n = x.read(&mut p).map_err(|e| e.to_string())?;
        let mut m = 0;
        while m < n {
            let k = y.read(&mut q[m..n]).map_err(|e| e.to_string())?;
            if k == 0 {
                return Ok(false);
            }
            m += k;
        }
        if p[..n] != q[..n] {
            return Ok(false);
        }
        if n == 0 {
            return Ok(y.read(&mut q[..1]).map_err(|e| e.to_string())? == 0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(path: &std::path::Path) -> Handle {
        unsafe {
            OpenForAccess(
                wide(&path.to_string_lossy()).as_ptr(),
                READ_CONTROL | FILE_READ_ATTRIBUTES,
                FILE_SHARE_ALL,
                null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                null_mut(),
            )
        }
    }

    #[test]
    fn a_held_lock_delays_updates_of_its_object_and_no_other() {
        use std::time::{Duration, Instant};
        let dir = std::env::temp_dir().join(format!("yamakan-lock-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b) = (dir.join("a"), dir.join("b"));
        std::fs::write(&a, b"a").unwrap();
        std::fs::write(&b, b"b").unwrap();
        const HELD: Duration = Duration::from_millis(1500);
        // On another thread: a mutex is recursive on the thread that holds it,
        // so a holder on this thread would prove nothing.
        let (locked, is_locked) = std::sync::mpsc::channel();
        let holder = {
            let a = a.clone();
            std::thread::spawn(move || {
                let object = open(&a);
                let held = AccessLock::acquire(object).unwrap();
                locked.send(()).unwrap();
                std::thread::sleep(HELD);
                drop(held);
                unsafe { CloseHandle(object) };
            })
        };
        is_locked.recv().unwrap();
        let started = Instant::now();
        let sid = container_sid().unwrap();
        set_access(&b.to_string_lossy(), sid, Some((0, FILE_GENERIC_READ))).unwrap();
        assert!(started.elapsed() < HELD / 2, "held up by another object's lock");
        set_access(&a.to_string_lossy(), sid, Some((0, FILE_GENERIC_READ))).unwrap();
        assert!(started.elapsed() >= HELD / 2, "the object's own lock did not hold");
        holder.join().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_tools_folder_is_its_junctions_target_and_otherwise_itself() {
        let dir = std::env::temp_dir().join(format!("yamakan-tools-root-{}", std::process::id()));
        let target = dir.join("target");
        let link = dir.join("link");
        std::fs::create_dir_all(&target).unwrap();
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .output()
            .unwrap();
        assert!(made.status.success(), "mklink: {}", String::from_utf8_lossy(&made.stderr));
        let same = |a: &std::path::Path, b: &std::path::Path| {
            std::fs::canonicalize(a).unwrap() == std::fs::canonicalize(b).unwrap()
        };
        let resolved = tools_root(&link);
        assert!(resolved.is_absolute());
        assert!(same(&resolved, &target), "{} is not the target", resolved.display());
        // A folder made in what it gives is in the target, and is seen through the junction.
        std::fs::create_dir(resolved.join("made")).unwrap();
        assert!(link.join("made").is_dir());
        // A plain folder is itself; a junction to a folder that is gone is left as it is.
        assert_eq!(tools_root(&target), target);
        std::fs::remove_dir(target.join("made")).unwrap();
        std::fs::remove_dir(&link).unwrap();
        std::fs::remove_dir(&target).unwrap();
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .output()
            .unwrap();
        assert!(made.status.success());
        assert_eq!(tools_root(&link), link);
        std::fs::remove_dir(&link).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_staged_folder_made_without_the_grant_is_granted_with_each_of_its_files() {
        let dir = std::env::temp_dir().join(format!("yamakan-staged-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (exe, dll) = (dir.join("tool.exe"), dir.join("companion.dll"));
        std::fs::write(&exe, b"exe").unwrap();
        std::fs::write(&dll, b"dll").unwrap();
        let sid = container_sid().unwrap();
        let change_time = |file: &std::path::Path| {
            let mut info = [0u64; 6];
            let handle = open(file);
            unsafe {
                assert_ne!(GetFileInformationByHandleEx(handle, 0, info.as_mut_ptr() as *mut c_void, 40), 0);
                CloseHandle(handle);
            }
            info[3]
        };
        let before = change_time(&dll);
        std::thread::sleep(std::time::Duration::from_millis(50));
        grant_staged(&dir, sid).unwrap();
        assert_ne!(change_time(&dll), before, "the file was not granted");
        // Granted now: each later launch writes nothing.
        let (granted_exe, granted_dll) = (change_time(&exe), change_time(&dll));
        std::thread::sleep(std::time::Duration::from_millis(50));
        grant_staged(&dir, sid).unwrap();
        assert_eq!(change_time(&exe), granted_exe);
        assert_eq!(change_time(&dll), granted_dll);
        // The exact grant is the one a staged tool needs.
        set_access(&dll.to_string_lossy(), sid, Some((0, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE))).unwrap();
        assert_eq!(change_time(&dll), granted_dll, "the grant differs from read and run");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_linked_staged_folder_is_refused_and_a_copy_in_flight_is_left_alone() {
        let dir = std::env::temp_dir().join(format!("yamakan-staged-link-{}", std::process::id()));
        let elsewhere = dir.join("elsewhere");
        let staged = dir.join("tool-1-2");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(elsewhere.join("private.txt"), b"x").unwrap();
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&staged)
            .arg(&elsewhere)
            .output()
            .unwrap();
        assert!(made.status.success());
        let sid = container_sid().unwrap();
        // A junction where a staged folder should be is refused: nothing behind it is granted.
        assert!(grant_staged(&staged, sid).is_err());
        std::fs::remove_dir(&staged).unwrap();
        // A real staged folder with another procd's copy in flight: the copy is skipped.
        std::fs::create_dir(&staged).unwrap();
        std::fs::write(staged.join("tool.exe"), b"exe").unwrap();
        let partial = staged.join("tool.exe.1.2.partial");
        std::fs::write(&partial, b"ex").unwrap();
        let change_time = |file: &std::path::Path| {
            let mut info = [0u64; 6];
            let handle = open(file);
            unsafe {
                assert_ne!(GetFileInformationByHandleEx(handle, 0, info.as_mut_ptr() as *mut c_void, 40), 0);
                CloseHandle(handle);
            }
            info[3]
        };
        let before = change_time(&partial);
        std::thread::sleep(std::time::Duration::from_millis(50));
        grant_staged(&staged, sid).unwrap();
        assert_eq!(change_time(&partial), before, "a copy in flight was granted");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_update_that_changes_nothing_writes_nothing() {
        let dir = std::env::temp_dir().join(format!("yamakan-same-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("f");
        std::fs::write(&file, b"f").unwrap();
        let path = file.to_string_lossy().to_string();
        let sid = container_sid().unwrap();
        set_access(&path, sid, Some((0, FILE_GENERIC_READ))).unwrap();
        // The change time moves on a write of the access list and not otherwise.
        let change_time = || {
            let mut info = [0u64; 6];
            let handle = open(&file);
            unsafe {
                assert_ne!(GetFileInformationByHandleEx(handle, 0, info.as_mut_ptr() as *mut c_void, 40), 0);
                CloseHandle(handle);
            }
            info[3]
        };
        let before = change_time();
        std::thread::sleep(std::time::Duration::from_millis(50));
        set_access(&path, sid, Some((0, FILE_GENERIC_READ))).unwrap();
        assert_eq!(change_time(), before, "an unchanged grant was written");
        set_access(&path, sid, None).unwrap();
        assert_ne!(change_time(), before, "a real revoke was not written");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
