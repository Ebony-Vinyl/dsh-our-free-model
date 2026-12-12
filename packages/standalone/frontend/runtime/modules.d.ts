declare module '*?channel-page' {
  export function show(kind: 'channels' | 'eac', summary: import('../types').Summary & { reload(): void }): void
  export function hide(): void
}
declare module '*?eac-page' {
  export function show(kind: 'channels' | 'eac', summary: import('../types').Summary & { reload(): void }): void
  export function hide(): void
}
