/** Message APIs return [result, error]; a resolved promise alone is not success. */
export async function sendRTMOfflineFallback(
  message: { sendMsgToUserBox(receiver: string, text: string): Promise<[number | null, Error | null]> },
  receiver: string,
  text: string,
): Promise<'offline' | 'failed'> {
  try {
    const [result, error] = await message.sendMsgToUserBox(receiver, text);
    return error || result === null ? 'failed' : 'offline';
  } catch { return 'failed'; }
}
