# Radio choices that need another step

One pattern for every `PolicyRadioOption` group, desktop and mobile.

## Rules

1. **Choosing an option opens nothing.** No folder picker, file picker, or dialog runs from `onSelect`. The option's own controls (Choose folder, Browse…) do that.
2. **An option's own controls always show.** Pass its `footer` whether or not it is chosen; never swap it for `undefined` while another option is chosen. Until it is chosen the footer is dimmed and every control in it is disabled (desktop: a disabled `fieldset`, keyboard included; mobile: no touch and hidden from accessibility), and a click or tap on it chooses the option.
3. **A chosen option that still lacks its step wears `attention`** (the yellow border): a folder not set yet, a path that is not absolute, a data folder that is unreadable or holds a `.upriv` that is not a data folder, a driver to install. A list row whose path is missing or refused wears it whether it is selected or not, since it holds the save, and another device's group wears it while one of its rows does, collapsed or not. A folder list the window needs a folder from while nothing is selected (encrypted vaults turned on with no unlocked folder chosen) puts attention on every choice, with a line saying why (`selectionMissing`). A password the primary action checks itself (the vault `.7z` and plain-text `.zip` exports) is missing until it is typed, and again once it is refused, until it is edited. Pass `attention` only for the missing step; `PolicyRadioOption` shows it only while the option is checked. What clears the step sits inside that card: an option's `footer`, or a folder list's `selectedFooter` (the data folder's Retry). A path the rules refuse says why on its own row and offers no Retry, since checking it again changes nothing.
4. **The primary action waits** (Continue, Apply, Export copy, Save, Create) while that step is missing. The section reports it the usual way: the gate's `blocksPrimary`, a folder list row's problem (`rowProblems`, `listDraftBlocks`), a create-wizard field error, or the export's `vaultExportPending`. A data folder's Export panel (in its choice's card, opened from the ⋯ menu) is no option and wears no border: a name it cannot use says why under the field, and its Export waits while `dataFolderExportPending` names a missing name or folder. A missing step that another device's settings can cause (an unlocked folder no list chooses, `encryptedFolderUnchosen`) holds the save only when the window's own draft creates it, so it never blocks an unrelated change.
5. **Not while a check runs.** A disk check or a zip probe in flight is `checking` / pending: no attention yet, the primary still waits.
6. **The choice survives an empty field.** Clearing a path does not jump back to another option: a list row keeps its place and stays selected with an empty path, which never reaches disk (`rowProblems` holds Save).
7. **Folder paths are editable text on desktop** (`PathField` with `onChange`, placeholder `modal.folder_field.placeholder`), beside a Browse… button that keeps working, and the reveal button inside the field. Keep the text as typed (trim only when it is saved or sent). A typed row path is checked after `FOLDER_PATH_CHECK_DELAY_MS`, reading `checking` from the first key. An export's folder is the `ExportFolderField`.
8. **Phone folders.** Pick local folders with the Android storage picker. A remote editor may propose a phone address without a grant. Confirm access on the owning phone and ask again if the selected folder differs.
9. **Windows start with the first option chosen** when that option needs no extra step (Data folder: the folder in use; "Where should the files go?": Beside the data folder).
10. **A folder list is one radio group.** A row's radio part (radio, label, path, status) is the only part that selects it; its actions (Edit for the name and the path, open, Copy path, move, delete) sit in its ⋯ menu outside the radio, which stays enabled and never selects it. Other devices' groups have no radio.
11. **Enter moves to the next step.** In a field before an export folder (a vault export password, the name in a data folder's Export panel), Enter (Return on a phone) stays put while that field's own step is missing. While the folder is missing it opens the picker (`chooseIfMissing`): desktop also puts the cursor in the folder field, so a cancelled pick can be typed. Once nothing is missing it runs the primary action.
12. **Choosing an option focuses its primary input.** When a `PolicyRadioOption`'s `footer` holds an editable text, number, or password input, selecting or tapping the card focuses that primary input (desktop finds the first editable input in the footer; mobile takes `primaryInputRef` so the soft keyboard opens). Mounting with an option already chosen does not steal focus.

## Do not

- Call `pickFolder` (or any picker) from `onSelect`, or open a save dialog from the primary action: the folder is the option's step.
- Hide an option's controls until it is chosen (`footer={checked ? … : undefined}`).
- Flip a chosen folder option or row back to another choice because its path was cleared.
- Select a row from one of its actions.
- Trim a path on every keystroke (spaces inside folder names disappear).
- Mark `attention` on an option that is not the one missing the step.
