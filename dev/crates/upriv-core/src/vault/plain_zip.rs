//! Plain-text `.zip` export: the vault's readable files in its package, so
//! `My notes-plain-text.zip` holds `My notes-plain-text/my-notes/` with the
//! files directly inside and `My notes-plain-text/.upriv-meta/` beside it.
//! It is the person's way to take their data out with no app and no password.
//!
//! This export and a `.7z` with no password are the two that put readable vault
//! bytes on ordinary disk, by the person's own choice and only behind the vault
//! password. Each file is decrypted one chunk at a time straight into the zip;
//! nothing is staged. A worker thread decrypts the next chunks while the zip is
//! written, holding at most [`DECRYPT_QUEUE_CHUNKS`] of them in RAM, each wiped
//! once it is used. The file is written owner-only. Until it is complete it is
//! a `.upriv-part` with a record in `state.json`: a stop or a failure
//! overwrites it and removes it, and a later launch does the same for what a
//! crash left behind (`super::unfinished`).

use std::io::{Read, Write};
use std::path::Path;
use std::sync::mpsc::{sync_channel, Receiver};

use zeroize::Zeroizing;

use zip::write::FileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::error::Result;
use crate::host_fs::File;
use crate::session::Job;
use crate::store::{is_reserved_logical, VaultIndex, VaultNode, CHUNK_SIZE};

use super::found_vault::PLAIN_ZIP_COMMENT;
use super::meta_folder::MetaFile;
use super::package::Package;
use super::seven_zip_pack::{
    archive_member_name, decrypt_in_order, export_dir_nodes, export_file_nodes, file_size,
    LogicalSource, QueuedFile, ReadableExport, DECRYPT_QUEUE_CHUNKS,
};
use super::zip_io::{
    finish_zip_file, job_zip_file, zip_entry_overhead, zip_err, PacedFile, ZIP_SLACK,
};

/// At most how many bytes an export of the files of `index` in `package` takes
/// when nothing compresses them, as [`write_plain_zip`] and an uncompressed
/// `.7z` write them: each file, what each entry adds, and [`ZIP_SLACK`], which
/// also holds the few small files beside them.
pub(super) fn stored_export_bytes(index: &VaultIndex, package: &Package) -> u64 {
    let dirs = export_dir_nodes(index, &is_reserved_logical);
    let files = export_file_nodes(index, &is_reserved_logical);
    let sizes = files.iter().map(|node| file_size(node));
    let entries = dirs.iter().chain(&files);
    let names = entries.map(|node| zip_entry_overhead(&package.member(&node.path)) + 1);
    sizes.chain(names).fold(ZIP_SLACK, u64::saturating_add)
}

/// Stored zip of the vault's logical files in `package` at `dest`. Each
/// write fails once `job` is asked to stop; its progress counts the logical
/// bytes written. A file whose data is missing or damaged goes in with zeros
/// in those parts, so it keeps its place and size, and is named in the result.
pub(super) fn write_plain_zip(
    source: LogicalSource<'_>,
    index: &VaultIndex,
    package: &Package,
    meta_files: &[MetaFile],
    dest: &Path,
    file: File,
    job: &Job,
) -> Result<ReadableExport> {
    job.ensure_running()?;
    let dirs = export_dir_nodes(index, &is_reserved_logical);
    let files = export_file_nodes(index, &is_reserved_logical);
    job.set_total(files.iter().map(|node| file_size(node)).sum());

    let mut zip = ZipWriter::new(job_zip_file(job, PacedFile::new(file)));
    let options = FileOptions::default().compression_method(CompressionMethod::Stored);
    zip.set_comment(PLAIN_ZIP_COMMENT);
    // The package folders go in first, so even an empty vault is its package.
    for folder in package.folders() {
        let trimmed = folder.trim_end_matches('/');
        zip.add_directory(format!("{}/", archive_member_name(trimmed)?), options)
            .map_err(|e| zip_err(dest, e))?;
    }
    for dir in dirs {
        let name = archive_member_name(&package.member(&dir.path))?;
        zip.add_directory(format!("{name}/"), options)
            .map_err(|e| zip_err(dest, e))?;
    }
    // What the export carries about the vault sits beside its folder.
    for file in meta_files {
        zip.start_file(archive_member_name(&package.beside(&file.path()))?, options)
            .map_err(|e| zip_err(dest, e))?;
        zip.write_all(&file.bytes).map_err(|e| zip_err(dest, e))?;
    }
    let (decrypted, queue) = sync_channel(DECRYPT_QUEUE_CHUNKS);
    let files = files.as_slice();
    let unreadable = std::thread::scope(|scope| {
        let worker = std::thread::Builder::new()
            .name("upriv-plain-decrypt".into())
            .spawn_scoped(scope, move || {
                decrypt_in_order(source, files, decrypted, job)
            })?;
        let written = write_files(&mut zip, &queue, files, package, options, dest, job);
        // Without its reader the worker stops at its next chunk.
        drop(queue);
        let read = worker
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        // A decrypt failure is the error: it is why the zip ran dry.
        job.settle(read.and_then(|unreadable| written.map(|()| unreadable)))
    })?;
    Ok(ReadableExport {
        size: finish_zip_file(zip, dest)?,
        unreadable,
    })
}

/// Each of `files` into `zip`, its plaintext taken from `queue` in order.
fn write_files<W: Write + std::io::Seek>(
    zip: &mut ZipWriter<W>,
    queue: &Receiver<Zeroizing<Vec<u8>>>,
    files: &[&VaultNode],
    package: &Package,
    options: FileOptions,
    dest: &Path,
    job: &Job,
) -> Result<()> {
    let mut buf = Zeroizing::new(vec![0u8; CHUNK_SIZE as usize]);
    for node in files {
        job.ensure_running()?;
        let name = archive_member_name(&package.member(&node.path))?;
        let large = file_size(node) >= u64::from(u32::MAX);
        zip.start_file(name, options.large_file(large))
            .map_err(|e| zip_err(dest, e))?;
        let mut plaintext = QueuedFile::new(queue, job, file_size(node));
        loop {
            let read = plaintext.read(&mut buf).map_err(|e| zip_err(dest, e))?;
            if read == 0 {
                break;
            }
            zip.write_all(&buf[..read]).map_err(|e| zip_err(dest, e))?;
        }
    }
    Ok(())
}
