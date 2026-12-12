import type { VaultRootService } from "@upriv/shared";
import {
  rpcDataFolderApply,
  rpcDataFolderList,
  rpcDataFolderSearch,
  rpcDataFolderSize,
  rpcDataFolderStatus,
  rpcPickDirectory,
  rpcQuarantinedFileList,
  rpcVaultRootResolve,
  rpcVaultRootSuggestedCustomPath,
} from "@/lib/rpc";
import { desktopFileNoticeFeed } from "./fileNoticeFeed";
import { desktopTooNewStore } from "./tooNewStore";

/** Electron → upriv-daemon data folder calls (+ shell folder picker). */
export const desktopVaultRootService: VaultRootService = {
  resolve: async (options) => {
    const answer = await rpcVaultRootResolve(options);
    desktopFileNoticeFeed.push(answer.fileNotices);
    desktopTooNewStore.set(answer.tooNew);
    return answer;
  },
  list: () => rpcDataFolderList(),
  size: () => rpcDataFolderSize(),
  quarantinedFiles: (vaultId) => rpcQuarantinedFileList(vaultId),
  status: (path) => rpcDataFolderStatus(path),
  apply: (request) => rpcDataFolderApply(request),
  search: (job) => rpcDataFolderSearch(job),
  suggestedCustomRootPath: () => rpcVaultRootSuggestedCustomPath(),
  pickFolder: (defaultPath, title) => rpcPickDirectory(defaultPath, title),
};
