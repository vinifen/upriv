# Windows, keyboard, pickers, and menus

How wide a window is, what it does when its work ends, when the phone's keyboard and a file picker open, and what a menu keeps in sight. Desktop and mobile alike.

## How wide a window is

A window picks one of five sizes by what it holds (`size` of `Modal`, `MODAL_WIDTHS`), and never writes a width of its own. On a phone they count on a tablet and on its side.

| `size` | Up to | For |
|--------|-------|-----|
| `question` | 448 px | A short question, or one password: Unlock, Delete now, Delete group, the file manager's questions, Reset workspace, a driver to install |
| `form` | 576 px | A question with a list or a form in it: Close now, Quit now, the quit's list, Overwrite files, Import into vault, items that cannot be imported, Delete vault, recovery, the plain-text folder's windows |
| `list` | 672 px | A list to work in: Backups, Data folder, Setup, Unclaimed data |
| `page` | 768 px | Settings and reading: App settings, vault settings, groups, Create vault, Export copy, Info, Help, the third-party notices |
| `wide` | 1024 px | Logs |

A window about one vault or group names it beside its title, and the name takes a line of its own when both do not fit.

## When a window closes

1. **A window that does one thing closes when the thing is done**, and a list toast says what was done (New group, Group settings, Delete group, a vault's Group, a password, Unlock effort, or Storage change, Data folder's Apply, its Export panel, Export copy, Import into vault, Delete vault).
2. **App settings and a vault's General stay open when they save**, since a person often changes one thing after another there. The button reads Saved until the next edit (`useSettingsSave`), and the window says what the save has to say, such as a folder that kept its name. A list toast says it only when the window closed meanwhile.
3. **One press saves.** A second press is for what cannot be taken back or takes long: a password, Unlock effort, or Storage change, a delete, an insecure export, and the change of data folder in use. What a press does beyond its name shows above the button before it (Setup's Continue).
4. **Unsaved edits ask before they go** (`useCloseQuestion`), in the place of the footer's buttons; closing again, or a press on the window, takes the question back. While a window saves, its fields do not change, and they dim only past `LOADING_APPEAR_DELAY_MS` (`SavingFields`). After a failure only what did not save is still unsaved.
5. **A failure keeps it open**, with the reason in the window and with what was typed. A refused password is marked on its field, which takes the cursor in a window long enough to scroll it out of view (Export copy). On a phone a list toast is hidden behind an open window, so the reason never goes only to a toast.
6. **A Stop closes it too**, and the toast says it was stopped.
7. **A question closes on its answer.**
8. **A window whose work goes on in the vault's row closes when that work starts** (Rebuild, Delete the folder, Create vault).
9. **It can be closed while it saves or its job runs.** The work goes on, and a list toast says how it ended ([`operation-durations.md`](operation-durations.md) rule 6). The windows of rule 1 that save share `useWindowSave`.
10. **Places to work in stay open:** Backups, Logs, Unclaimed data, and the Data folder window while folders marked for deletion are being deleted, since their progress shows only there. On a phone the list's toast shows above Backups and the Data folder window (`overlay`), which report there.
11. **Escape answers the top window alone** (`useWindowEscape`): a window under another never closes, and the file manager never minimizes, for a key pressed in the one above.
12. A toast lasts 5 s, and 8 s when it has more than one sentence. On a phone the window closes first, then the toast shows.

## What opens inside a window

A panel that opens inside a window (a confirmation, a row's editor) scrolls into sight, however long the list above it is: `useRevealWhen` on desktop, `RevealedView` on a phone. On a phone the layout alone sizes a window, with or without a footer; no measured height does.

## When the phone's keyboard opens

1. **It opens when typing is the next step:** what the person just opened starts with an empty field to type in, or is a rename.
2. **It stays closed** where there is something to read or choose first, where the field is already filled, when the person comes back to a place, and on a press on a radio card that is already chosen.
3. A field that shows up together with its window takes the ref of `useOpeningFocus`. `autoFocus` lands before Android lets the window take the keyboard, so it works only for a field that shows up inside a window already open. The steps of the create wizard follow the same rule through `focusOpensKeyboard`.
4. **What is being typed stays in sight.** A window measures its height from the room the keyboard leaves (`onLayout` of its root), never from the height of the screen, and a list that holds a name being typed keeps its rows attached (`removeClippedSubviews={false}`): Android takes the focus from a row it takes out.

## When a picker opens

1. **Only from the button that names it:** Choose folder, Choose file, Choose files, Browse…, Import files, Import folder, Add folder, and a phone row's Confirm.
2. Never from Enter, from choosing an option, or from Export. With the folder missing, Enter puts the cursor in the folder field on desktop and closes the keyboard on a phone, so the field and its button show.
3. A picked folder fills its field and starts nothing. The primary action starts the work.

## Delete and Remove

**Delete** erases data. **Remove** takes something off a list or out of a place, and its files stay. Each has its own icon (`trash`, `remove`). The words in every locale: [`LOCALE.md`](../../dev/docs/LOCALE.md).

## Menus

One mechanism decides what waits under **More options** in every menu (`useMoreOptions`): an entry with `more`, and every entry that is `disabled`, with its reason. The places are read when the menu opens, so an entry that turns on or off meanwhile keeps its place. A menu never moves an entry by hand because it is off.

A phone's Back button closes the menu or the list of choices that shows, and only the next press closes the window under it. `DropdownOverlayProvider` decides it for the screen and for every window.

## Do not

- Give a window a width that is not one of the five.
- Leave a one-thing window open once its work is done, or close it with no toast.
- Ask for a second press to save.
- Refuse to close a window because it saves.
- Show a failure only in a toast while its window is open.
- Open a picker or start an export as a side effect of another action.
- Use `autoFocus` on a phone field that shows up with its window.
- Say Delete for something whose files stay, or Remove for something that erases them.
