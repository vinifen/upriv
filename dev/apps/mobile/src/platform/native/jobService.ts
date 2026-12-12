import type { JobService } from "@upriv/shared";
import { rpcJobHurry, rpcJobSkipBackup, rpcJobStatus, rpcJobStop } from "@/lib/rpc";

/** Native → `upriv-ffi` `job_status` / `job_stop` / `job_skip_backup` / `job_hurry`. */
export const nativeJobService: JobService = {
  status: (job) => rpcJobStatus(job),
  stop: (job, by) => rpcJobStop(job, by),
  skipBackup: (job) => rpcJobSkipBackup(job),
  hurry: (job) => rpcJobHurry(job),
};
