//! Windows access control: the account Upriv runs as, and security
//! descriptors written as SDDL.

use std::ffi::c_void;
use std::io;
use std::ptr::null_mut;

/// Read access to a token.
const TOKEN_QUERY: u32 = 0x0008;
/// `TokenUser`: the account a token runs as.
const TOKEN_USER: i32 = 1;
const SDDL_REVISION_1: u32 = 1;

#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> *mut c_void;
    fn CloseHandle(handle: *mut c_void) -> i32;
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
}

#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(process: *mut c_void, access: u32, token: *mut *mut c_void) -> i32;
    fn GetTokenInformation(
        token: *mut c_void,
        class: i32,
        information: *mut c_void,
        length: u32,
        returned: *mut u32,
    ) -> i32;
    fn ConvertSidToStringSidW(sid: *mut c_void, text: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16,
        revision: u32,
        descriptor: *mut *mut c_void,
        size: *mut u32,
    ) -> i32;
}

/// `SID_AND_ATTRIBUTES`, which the answer to `TokenUser` starts with.
#[repr(C)]
struct SidAndAttributes {
    sid: *mut c_void,
    _attributes: u32,
}

/// A handle Windows opened, closed when dropped.
struct OwnedHandle(*mut c_void);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

/// Memory Windows allocated for a call's answer, freed when dropped.
struct LocalMemory(*mut c_void);

impl Drop for LocalMemory {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

/// The account this process runs as: its token's answer to `TokenUser`,
/// which holds the account's SID.
pub(crate) struct ProcessUser {
    /// `usize` units keep the answer, which starts with a pointer, aligned.
    answer: Vec<usize>,
}

impl ProcessUser {
    pub(crate) fn read() -> io::Result<Self> {
        let mut token = null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = OwnedHandle(token);
        let mut needed = 0u32;
        unsafe { GetTokenInformation(token.0, TOKEN_USER, null_mut(), 0, &mut needed) };
        let unit = std::mem::size_of::<usize>();
        let units = (needed as usize)
            .max(std::mem::size_of::<SidAndAttributes>())
            .div_ceil(unit);
        let mut answer = vec![0usize; units];
        let length = u32::try_from(answer.len() * unit).map_err(io::Error::other)?;
        let read = unsafe {
            GetTokenInformation(
                token.0,
                TOKEN_USER,
                answer.as_mut_ptr().cast(),
                length,
                &mut needed,
            )
        };
        if read == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { answer })
    }

    /// The account's SID, valid while `self` lives.
    pub(crate) fn sid(&self) -> *mut c_void {
        unsafe { self.answer.as_ptr().cast::<SidAndAttributes>().read() }.sid
    }

    /// The SID as Windows writes it (`S-1-5-21-…`).
    pub(crate) fn sid_text(&self) -> io::Result<String> {
        let mut text = null_mut();
        if unsafe { ConvertSidToStringSidW(self.sid(), &mut text) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let text = LocalMemory(text.cast());
        let start = text.0.cast::<u16>().cast_const();
        let len = (0..)
            .take_while(|&index| unsafe { *start.add(index) } != 0)
            .count();
        String::from_utf16(unsafe { std::slice::from_raw_parts(start, len) })
            .map_err(io::Error::other)
    }
}

/// The security descriptor `sddl` describes, in self-relative form: one run
/// of bytes a caller can copy.
pub(crate) fn descriptor_from_sddl(sddl: &str) -> io::Result<Vec<u8>> {
    let text: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
    let mut descriptor = null_mut();
    let mut size = 0u32;
    let made = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            text.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            &mut size,
        )
    };
    if made == 0 {
        return Err(io::Error::last_os_error());
    }
    let descriptor = LocalMemory(descriptor);
    if size == 0 {
        return Err(io::Error::other("the security descriptor is empty"));
    }
    Ok(unsafe { std::slice::from_raw_parts(descriptor.0.cast::<u8>(), size as usize) }.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `SECURITY_DESCRIPTOR_RELATIVE`'s control bits.
    const SE_DACL_PRESENT: u16 = 0x0004;
    const SE_DACL_PROTECTED: u16 = 0x1000;
    const SE_SELF_RELATIVE: u16 = 0x8000;

    #[test]
    fn the_process_runs_as_an_account_with_a_sid() {
        let user = ProcessUser::read().expect("the process token names its account");
        let sid = user.sid_text().expect("the SID reads as text");
        assert!(sid.starts_with("S-1-"), "{sid}");
    }

    #[test]
    fn an_sddl_descriptor_comes_back_self_relative() {
        let descriptor = descriptor_from_sddl("O:SYG:SYD:P(A;;FA;;;SY)").expect("valid SDDL");
        assert_eq!(descriptor[0], 1, "revision");
        let control = u16::from_le_bytes([descriptor[2], descriptor[3]]);
        assert_ne!(control & SE_SELF_RELATIVE, 0);
        assert_ne!(control & SE_DACL_PRESENT, 0);
        assert_ne!(control & SE_DACL_PROTECTED, 0);
    }

    #[test]
    fn text_that_is_not_sddl_makes_no_descriptor() {
        assert!(descriptor_from_sddl("not a descriptor").is_err());
    }
}
