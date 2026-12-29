# Windows, keyboard, pickers, and menus

What a window does when its work ends, when the phone's keyboard and a file picker open, and what a menu keeps in sight. Desktop and mobile alike.

## When a window closes

1. **A window that does one thing closes when the thing is done**, and a list toast says what was done (New group, Group settings, Delete group, vault settings, System settings, a password, Unlock effort, or Storage change, Data folder's Apply, its Export panel, Export copy, Import into vault, Delete vault).
2. **A failure keeps it open**, with the reason in the window and with what was typed. A refused password is marked on its field, which takes the cursor in a window long enough to scroll it out of view (Export copy). On a phone a list toast is hidden behind an open window, so the reason never goes only to a toast.
3. **A Stop closes it too**, and the toast says it was stopped.
4. **A question closes on its answer.**
5. **A window whose work goes on in the vault's row closes when that work starts** (Rebuild, Delete the folder, Create vault).
6. **It can be closed while it saves or its job runs.** The work goes on, and a list toast says how it ended ([`operation-durations.md`](operation-durations.md) rule 6). The groups' windows share `useWindowSave`.
7. **Places to work in stay open:** Backups, Logs, Unclaimed data, and the Data folder window while folders marked for deletion are being deleted, since their progress shows only there. On a phone the list's toast shows above Backups and the Data folder window (`overlay`), which report there.
8. A toast lasts 5 s, and 8 s when it has more than one sentence. On a phone the window closes first, then the toast shows.

## What opens inside a window

A panel that opens inside a window (a confirmation, a row's editor) scrolls into sight, however long the list above it is: `useRevealWhen` on desktop, `RevealedView` on a phone. On a phone the layout alone sizes a window, with or without a footer; no measured height does.

## When the phone's keyboard opens

1. **It opens when typing is the next step:** what the person just opened starts with an empty field to type in, or is a rename.
2. **It stays closed** where there is something to read or choose first, where the field is already filled, when the person comes back to a place, and on a press on a radio card that is already chosen.
3. A field that shows up together with its window takes the ref of `useOpeningFocus`. `autoFocus` lands before Android lets the window take the keyboard, so it works only for a field that shows up inside a window already open. The steps of the create wizard follow the same rule through `focusOpensKeyboard`.
4. **What is being typed stays in sight.** A window measures its height from the room the keyboard leaves (`onLayout` of its root), never from the height of the screen, and a list that holds a name being typed keeps its rows attached (`removeClippedSubviews={false}`): Android takes the focus from a row it takes out.

## When a picker opens

1. **Only from the button that names it:** Choose folder, Choose file, Browse…, Import files, Import folder, Add folder, and a phone row's Confirm.
2. Never from Enter, from choosing an option, or from Export. With the folder missing, Enter puts the cursor in the folder field on desktop and closes the keyboard on a phone, so the field and its button show.
3. A picked folder fills its field and starts nothing. The primary action starts the work.

## Delete and Remove

**Delete** erases data. **Remove** takes something off a list or out of a place, and its files stay. Each has its own icon (`trash`, `remove`). The words in every locale: [`LOCALE.md`](../../dev/docs/LOCALE.md).

## Menus

One mechanism decides what waits under **More options** in every menu (`useMoreOptions`): an entry with `more`, and every entry that is `disabled`, with its reason. The places are read when the menu opens, so an entry that turns on or off meanwhile keeps its place. A menu never moves an entry by hand because it is off.

A phone's Back button closes the menu or the list of choices that shows, and only the next press closes the window under it. `DropdownOverlayProvider` decides it for the screen and for every window.

## Do not

- Leave a one-thing window open with a Saved mark, or close it with no toast.
- Refuse to close a window because it saves.
- Show a failure only in a toast while its window is open.
- Open a picker or start an export as a side effect of another action.
- Use `autoFocus` on a phone field that shows up with its window.
- Say Delete for something whose files stay, or Remove for something that erases them.
