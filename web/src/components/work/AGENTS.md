# Work view (`web/src/components/work`)

The main-column Work page: Launch, Needs attention, All work, Routine health, Projects. Tabs render from
`TasksView.tsx`; the full-page GnoesisWork variant reuses the same components.

- Add a tab: extend `WorkTab` in `web/src/configStore.ts`, then both `TasksView.tsx` (tab list) and
  `GnoesisWork.tsx` (`TITLES` fails typecheck if you miss it; its nav list and the page it renders do not), and `lib/popout.ts`.
- Data comes from `configApi` (`web/src/lib/configApi.ts`) with `useVersion('routines'|'tasks')` to
  refetch when the server broadcasts a change. Never poll.
- `RoutineHealth.tsx` (sorting in `web/src/lib/routineHealth.ts`) shows each routine in one section and groups failures by `causeOf(lastError)` — auth / timeout / logic. Keep that
  split: an auth failure and a logic failure want different fixes, and collapsing them hides the
  single-credential win.
- Styles: `web/src/styles/work.css`, reuse the `attn-*` row classes and `rhop-*` additions.
- Verify: from the repo root, `npm run typecheck && npm run build`.
