// The plugins shipped with the bridge that the Settings page lists (the PWA adds its own, web/plugins/index.mjs). `parts`: where each one runs.
export const BUILTIN_CATALOG = [
  { id: 'attachments', title: 'Attachments', description: 'Files the agent sends you (cards, a viewer, downloads) and the photo picker. Off: the agent is not told how to send files.', parts: { device: true, web: true } },
  { id: 'secrets', title: 'Secrets', description: 'Secrets the agent asks for are kept in the vault and hidden from its view. Off: the agent cannot request secrets.', parts: { device: true, web: true } },
  { id: 'push', title: 'Notifications', description: 'Web Push to your phone when a run needs you or finishes.', parts: { device: true, web: true } },
  { id: 'push-key', title: 'Notification key', description: 'The coordinator\u2019s one push key, handed to every computer. Off: each computer keeps its own.', parts: { coordinator: true } },
  { id: 'vault', title: 'Secrets storage', description: 'Where the secrets vault is kept (the coordinator\u2019s database). Off: the secrets plugin cannot save or load secrets.', parts: { coordinator: true } },
];
