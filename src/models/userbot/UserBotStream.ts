// Public channel ID, independent of the chat token. Match the checker format.
export function botStream(id: string) {
    return { server: 'rtmp://mycast.xyz/live', streamKey: 'bot' + id.replace(/-/g, '').toLowerCase() };
}
