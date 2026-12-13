import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Dispatch,
  type SetStateAction,
} from "react";
import { accountMarker, type DeviceGroup } from "../domain";
import type { DeviceRegistry, DeviceSystem, DeviceLabel, FolderListKind } from "../domain";
import type { AppSettingsService } from "../services";
import { useOperationLimit } from "./useOperationLimit";

interface RegistryContext {
  names: DeviceRegistry;
  activation?: string | null;
  service?: AppSettingsService;
  onChange?: Dispatch<SetStateAction<DeviceRegistry>>;
}
const Context = createContext<RegistryContext>({ names: {} });

export function DeviceNamesProvider({
  children,
  ...value
}: RegistryContext & { children: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useDeviceRegistry() {
  return useContext(Context).names;
}

export function usePathPreview(path: string, local: boolean) {
  const { service } = useContext(Context);
  const [preview, setPreview] = useState<{
    path: string;
    stored: string | null;
    resolved: string | null;
  } | null>(null);
  useEffect(() => {
    if (!local || !path || !service?.previewPath) return;
    let current = true;
    void service.previewPath(path).then(
      (value) => {
        if (current) setPreview({ path, ...value });
      },
      () => {
        if (current) setPreview({ path, stored: null, resolved: null });
      },
    );
    return () => {
      current = false;
    };
  }, [path, local, service]);
  return !local ? { stored: path, resolved: null } : preview?.path === path ? preview : null;
}

/** Only the draft of a local copy gets an expanded address. */
export function useCopyPreview<F extends string>(
  group: DeviceGroup<F>,
  target: DeviceSystem | null,
) {
  const { service, activation } = useContext(Context);
  const [result, setResult] = useState<{
    group: DeviceGroup<F>;
    activation?: string | null;
    target: DeviceSystem;
    paths: string[];
  }>();
  useEffect(() => {
    const preview = service?.previewPath;
    if (!target || !preview || !group.rows.some((r) => accountMarker(group.system, r.path))) return;
    let current = true;
    void Promise.all(
      group.rows.map(async (row) => {
        const marker = accountMarker(group.system, row.path);
        if (!marker) return row.path;
        if (marker === "media" && target !== "linux") return "";
        const path = group.system === "windows" ? row.path.split("\\").join("/") : row.path;
        if (group.system !== "windows" && target === "windows" && path.includes("\\")) return "";
        try {
          const answer = await preview(path);
          return answer.stored ? (answer.resolved ?? "") : "";
        } catch {
          return "";
        }
      }),
    ).then((paths) => {
      if (current) setResult({ group, target, activation, paths });
    });
    return () => {
      current = false;
    };
  }, [group, service, target, activation]);
  const paths =
    result?.group === group && result.activation === activation && result.target === target
      ? result.paths
      : null;
  const pending =
    !!target &&
    !!service?.previewPath &&
    !paths &&
    group.rows.some((row) => accountMarker(group.system, row.path));
  return {
    pending,
    local: {
      ...group,
      rows: group.rows.map((row, i) =>
        accountMarker(group.system, row.path) ? { ...row, path: paths?.[i] ?? "" } : row,
      ),
    },
  };
}

export interface DeviceEditorProps {
  id: string;
  system: DeviceSystem;
  kind: FolderListKind;
  local?: boolean;
}

function sameLabel(current: DeviceLabel | undefined, expected: DeviceLabel | null) {
  return (
    current?.system === expected?.system &&
    current?.number === expected?.number &&
    current?.name === expected?.name
  );
}

export function useDeviceEditor({ id, system, kind, local }: DeviceEditorProps) {
  const { activation, names, service, onChange } = useContext(Context);
  const label = names[id];
  const [draft, setDraft] = useState<{
    name: string;
    activation: string;
    expected: DeviceLabel | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const serial = useRef(0);
  const { timedOut } = useOperationLimit(busy);
  useEffect(() => {
    if (timedOut) {
      serial.current++;
      setBusy(false);
      setFailed(true);
    }
  }, [timedOut]);
  // A reused component must not carry an edit or its in-flight reply to
  // another activation, group or label (even with the same short tag).
  useLayoutEffect(() => {
    setDraft(null);
    setBusy(false);
    setFailed(false);
    return () => {
      serial.current++;
    };
  }, [activation, id, kind, system, label?.number, label?.name]);
  const canEdit =
    activation &&
    service?.renameDevice &&
    (label ? label.system === system : local && kind !== "data_folder");
  const start = () => {
    if (activation) {
      setFailed(false);
      setDraft({ name: label?.name ?? "", activation, expected: label ?? null });
    }
  };
  const cancel = () => {
    serial.current++;
    setDraft(null);
    setBusy(false);
  };
  const save = async () => {
    if (!draft || !canEdit || busy || draft.activation !== activation || !service?.renameDevice)
      return;
    if ((draft.expected?.name ?? "") === draft.name.trim()) {
      cancel();
      return;
    }
    const token = ++serial.current;
    setBusy(true);
    try {
      const result = await service.renameDevice({
        ...draft,
        id,
        feature: kind === "backup" ? "backups" : kind === "unlocked" ? "unlocked" : null,
      });
      if (token === serial.current) {
        // Concurrent editors can finish in either order. Only this ID
        // belongs to this reply, the rest of its snapshot may be stale.
        const updated = result[id];
        if (updated)
          onChange?.((current) =>
            sameLabel(current[id], draft.expected) ? { ...current, [id]: updated } : current,
          );
        cancel();
      }
    } catch {
      if (token === serial.current) {
        setBusy(false);
        setFailed(true);
      }
    }
  };
  return {
    canEdit,
    start,
    cancel,
    save,
    busy,
    failed,
    editing: !!draft && draft.activation === activation,
    name: draft?.name ?? "",
    number: label?.number ?? 1,
    first: !label,
    change: (name: string) => setDraft((d) => (d ? { ...d, name } : null)),
  };
}
