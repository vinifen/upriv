import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { errorDisplayI18nKey } from "../../errors";
import { JOB_ERROR_CODES, isJobCancelled } from "../errors";
import { newJobId } from "../jobId";
import { VAULT_EXPORT_PROGRESS_COPY } from "../../vault-list/export";
import {
  KDF_CHANGE_PROGRESS_STAGES,
  PASSWORD_CHANGE_NO_BACKUP_PROGRESS_STAGES,
  PASSWORD_CHANGE_PROGRESS_STAGES,
  PASSWORD_FINISH_PROGRESS_STAGES,
  STORAGE_CHANGE_PROGRESS_STAGES,
  jobProgressFinishing,
  jobProgressLine,
  jobProgressPercent,
  jobStepCopy,
  parseJobStatus,
  type JobProgress,
  type JobProgressStage,
} from "../progress";

/** Same rule as core `is_valid_job_id`. */
const CORE_JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;

describe("newJobId", () => {
  it("is never reused and fits the ids core takes", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      const id = newJobId();
      expect(id).toMatch(CORE_JOB_ID);
      ids.add(id);
    }
    expect(ids.size).toBe(500);
  });
});

describe("parseJobStatus", () => {
  it("reads a running job, stoppable unless core says otherwise", () => {
    expect(parseJobStatus({ running: true, bytesDone: 5, bytesTotal: 10 })).toEqual({
      bytesDone: 5,
      bytesTotal: 10,
      stoppable: true,
      step: null,
    });
    expect(
      parseJobStatus({ running: true, bytesDone: 5, bytesTotal: 10, stoppable: false }),
    ).toEqual({ bytesDone: 5, bytesTotal: 10, stoppable: false, step: null });
  });

  it("reads the step of a job made of steps, and no other", () => {
    const status = (step: unknown) =>
      parseJobStatus({ running: true, bytesDone: 0, bytesTotal: 0, step })?.step;
    expect(status("applying_effort")).toBe("applying_effort");
    expect(status("rewriting_files")).toBe("rewriting_files");
    expect(status("updating_key_copies")).toBe("updating_key_copies");
    expect(status("updating_sizes")).toBe("updating_sizes");
    expect(status("overwriting_keys")).toBe("overwriting_keys");
    expect(status("overwriting_all")).toBe("overwriting_all");
    expect(status("removing")).toBe("removing");
    expect(status("unknown")).toBeNull();
    expect(status(null)).toBeNull();
  });

  it("is null when the job does not run or the answer is not an object", () => {
    expect(parseJobStatus({ running: false, bytesDone: 0, bytesTotal: 0 })).toBeNull();
    expect(parseJobStatus(null)).toBeNull();
    expect(parseJobStatus("running")).toBeNull();
  });
});

describe("jobProgressPercent", () => {
  it("is null until the work is measured", () => {
    expect(jobProgressPercent(null)).toBeNull();
    expect(jobProgressPercent({ bytesDone: 0, bytesTotal: 0 })).toBeNull();
  });

  it("rounds down and stays within 0 to 100", () => {
    expect(jobProgressPercent({ bytesDone: 1, bytesTotal: 3 })).toBe(33);
    expect(jobProgressPercent({ bytesDone: 3, bytesTotal: 3 })).toBe(100);
    expect(jobProgressPercent({ bytesDone: 9, bytesTotal: 3 })).toBe(100);
  });

  it("advances monotonically across every stage of a multi-step job", () => {
    const checkPlan = (stages: readonly JobProgressStage[]) => {
      let prev = -1;
      for (const stage of stages) {
        const samples: JobProgress[] = stage.measured
          ? [
              { bytesDone: 0, bytesTotal: 0, stoppable: true, step: stage.step },
              { bytesDone: 0, bytesTotal: 100, stoppable: true, step: stage.step },
              { bytesDone: 50, bytesTotal: 100, stoppable: true, step: stage.step },
              { bytesDone: 100, bytesTotal: 100, stoppable: true, step: stage.step },
            ]
          : [{ bytesDone: 0, bytesTotal: 0, stoppable: true, step: stage.step }];
        for (const sample of samples) {
          const next = jobProgressPercent(sample, stages);
          expect(next).not.toBeNull();
          expect(next!).toBeGreaterThanOrEqual(prev);
          prev = next!;
        }
      }
      if (stages[stages.length - 1]?.measured) expect(prev).toBe(100);
    };

    checkPlan(PASSWORD_CHANGE_PROGRESS_STAGES);
    checkPlan(PASSWORD_CHANGE_NO_BACKUP_PROGRESS_STAGES);
    checkPlan(PASSWORD_FINISH_PROGRESS_STAGES);
    checkPlan(KDF_CHANGE_PROGRESS_STAGES);
    checkPlan(STORAGE_CHANGE_PROGRESS_STAGES);
  });

  it("returns null for staged jobs until core reports a known step", () => {
    expect(jobProgressPercent(null, PASSWORD_CHANGE_PROGRESS_STAGES)).toBeNull();
    expect(
      jobProgressPercent(
        { bytesDone: 0, bytesTotal: 0, stoppable: true, step: null },
        PASSWORD_CHANGE_PROGRESS_STAGES,
      ),
    ).toBeNull();
  });
});

describe("jobProgressFinishing", () => {
  it("holds once every byte is copied and the job still runs", () => {
    expect(jobProgressFinishing({ bytesDone: 3, bytesTotal: 3 })).toBe(true);
    expect(jobProgressFinishing({ bytesDone: 2, bytesTotal: 3 })).toBe(false);
    expect(jobProgressFinishing({ bytesDone: 0, bytesTotal: 0 })).toBe(false);
    expect(jobProgressFinishing(null)).toBe(false);
  });
});

describe("jobProgressLine", () => {
  const copy = VAULT_EXPORT_PROGRESS_COPY;

  it("measures until core reports a total", () => {
    expect(jobProgressLine(null, copy)).toEqual({ key: copy.measuring });
    expect(jobProgressLine({ bytesDone: 0, bytesTotal: 0 }, copy)).toEqual({
      key: copy.measuring,
    });
  });

  it("shows the bytes done of the total, then finishing", () => {
    expect(jobProgressLine({ bytesDone: 512, bytesTotal: 2048 }, copy)).toEqual({
      key: copy.copying,
      params: { done: "512 B", total: "2.0 KB" },
    });
    expect(jobProgressLine({ bytesDone: 2048, bytesTotal: 2048 }, copy)).toEqual({
      key: copy.finishing,
    });
  });
});

describe("jobStepCopy", () => {
  it("names the step core reports, and the given line before one", () => {
    const running: JobProgress = {
      bytesDone: 5,
      bytesTotal: 10,
      stoppable: true,
      step: "rewriting_files",
    };
    expect(jobProgressLine(running, jobStepCopy(running, "job.step.unlocking")).key).toBe(
      "job.step.rewriting_files",
    );
    expect(jobStepCopy(null, "job.step.unlocking").measuring).toBe("job.step.unlocking");
  });
});

describe("job errors", () => {
  it("recognize a stop", () => {
    expect(isJobCancelled(new RpcError(JOB_ERROR_CODES.CANCELLED, "x"))).toBe(true);
    expect(isJobCancelled(new RpcError("io_error", "x"))).toBe(false);
    expect(isJobCancelled(new Error("x"))).toBe(false);
  });

  it("map a stop to its message", () => {
    expect(errorDisplayI18nKey(new RpcError(JOB_ERROR_CODES.CANCELLED, "x"))).toBe(
      "error.job_cancelled",
    );
  });
});
