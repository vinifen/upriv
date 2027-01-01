//! Structured app logs under `.upriv/logs/`.
//!
//! Emission: [`log_event`] / [`Logger`] → on-disk Upriv format.
//! UI reads via RPC (`log_list` / `log_get` / `log_delete`) → [`store`] / [`session`].
//!
//! Line format: SDD §3.1 Logs; matches `@upriv/shared` `domain/logs/format.ts`.

mod format;
mod level;
mod names;
mod options;
mod session;
mod store;
mod writer;

pub use format::format_log_line;
pub use level::LogLevel;
pub use options::LoggerOptions;
pub(crate) use session::give_up_logging;
pub use session::{
    clear_logging_session, data_folder_was_ready, delete_session_log_files, ensure_logging_session,
    flush_logging_session, install_logging_at, list_session_log_files, log_app_started,
    log_data_folder_entered, log_data_folder_leaving_on, log_data_folder_ready, log_event,
    read_session_log_file, reset_data_folder_ready, session_logger,
};
pub use store::{delete_log_files, list_log_files, read_log_file, LogFileInfo};
pub use writer::Logger;
