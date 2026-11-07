/**
 * Minimal Client half.
 *
 * The bundle declares `dsh.client`, so the profile expects an exported client
 * module. This version registers no slots: the manageable surface is the agent
 * tools, and a management panel is tracked in docs/ROADMAP.md. Keeping an empty
 * but valid registration means enabling the bundle never blanks a slot entry.
 *
 * @module dsh-connect-fast-https/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-connect-fast-https',
  factory() {
    return {
      apply() {
        // No Client-side contributions yet. Do not register an empty slot
        // entry: it would render nothing and still cost a mount.
      },
    }
  },
})
