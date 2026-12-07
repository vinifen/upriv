import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";

/** Read-only label/value row for system and vault info modals. */
export interface InfoField {
  id: string;
  label: string;
  value: string;
  /** Absolute OS path or `content://` URI the system file manager can open. */
  openPath?: string;
  /** HTTPS page opened from this row. */
  href?: string;
  /**
   * What this row opens: the third-party notices the app carries (in the
   * system's text viewer on desktop, in a window of the app on a phone).
   */
  opens?: "third_party_notices";
  /** Its value is still being read: the modal draws a skeleton in its place. */
  loading?: boolean;
}

export interface InfoSection {
  id: string;
  title: string;
  fields: InfoField[];
}

export type InfoTranslate = (key: I18nKey, params?: I18nParams) => string;
