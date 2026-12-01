# Unreleased

- Switching back to a collection reopens the journal page you left there, including while its save is settling.

- A first save interrupted before capture can recover with the original page identity and text when Journal reopens it.

- Approving Journal access again reopens the selected entry, or today’s saved entry when no page was selected. An empty day is labelled “New page”.

- On phones, the line you are typing stays visible above the keyboard and the status line instead of scrolling behind them.

- Choosing a date or a saved entry closes the entries dialog and returns focus to the writer.

- The entries sheet now lists saved entries in large collections instead of showing only notes on this device.

- Screen reader users can jump to the current journal date as the page’s main heading. The date still opens the entry picker.

- Local builds and development startup verify the SDK actually pinned by the app, using the same production metadata as publication.

- Keep newer journal text when a delayed change from another tab arrives while you type.

- Editing an entry in two tabs no longer silently overwrites another tab's text. Clean tabs follow saved changes; conflicting writing stays visible with copy and saved-version choices.

- Previous and next day arrows open that day's latest entry directly, or a blank page if it is empty. The date heading still opens the entry picker. Existing text and record identities stay preserved.

- The connection notice shows “Offline” when the SDK explicitly reports an offline connection, including while recent changes are waiting to sync. If a write stalls, is rejected, or has an unknown outcome, the footer keeps the warning visible while you type.
