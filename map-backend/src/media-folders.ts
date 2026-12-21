import path from 'node:path';

/**
 * Tours store their photo folder as a Windows path (\\Servlomuff2\Photo\...). On the Mac the same
 * share is mounted elsewhere; MEDIA_SHARE and MEDIA_ROOT say which share and where. With them set,
 * folders outside the share are refused: that server is open to the home network, and a tour's
 * folder can be edited there.
 *
 * Returns the folder to read, or null if it is refused. Without the settings it is used as it is.
 */
export function localMediaFolder(
  folder: string,
  share = process.env.MEDIA_SHARE,
  root = process.env.MEDIA_ROOT,
): string | null {
  if (!share || !root) {
    return folder;
  }
  const parts = (value: string) => value.split(/[\\/]+/).filter(Boolean);
  const shareParts = parts(share);
  const folderParts = parts(folder);
  const inShare =
    /^[\\/]{2}/.test(folder) &&
    shareParts.every((part, i) => part.toLowerCase() === folderParts[i]?.toLowerCase());
  const rest = folderParts.slice(shareParts.length);
  if (!inShare || rest.includes('..')) {
    return null;
  }
  return path.join(root, ...rest);
}
