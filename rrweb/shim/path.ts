import { call } from './transport';
export const homeDir = () => call<string>('__rr_home');
export const documentDir = async () => `${await call<string>('__rr_home')}/Documents`;
export const videoDir = async () => `${await call<string>('__rr_home')}/Videos`;
// Same result as Tauri's dirname for the relay's paths (POSIX or Windows); computed locally, no round trip.
export const dirname = async (path: string): Promise<string> => {
  const trimmed = path.replace(/(?<=.)[\\/]+$/, '');
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (cut < 0) throw new Error(`path ${path} has no parent`);
  const parent = trimmed.slice(0, cut);
  if (parent === '') return trimmed[0];
  return /^[A-Za-z]:$/.test(parent) ? `${parent}${trimmed[cut]}` : parent;
};
// Paths are the server's: Windows paths keep backslashes, everything else uses '/'
export const join = async (...parts: string[]): Promise<string> => {
  const sep = parts.some((p) => /^[A-Za-z]:[\\/]|\\/.test(p)) ? '\\' : '/';
  return parts
    .filter((p) => p !== '')
    .map((p, i) => (i === 0 ? p.replace(/[\\/]+$/, '') || p : p.replace(/^[\\/]+|[\\/]+$/g, '')))
    .join(sep);
};
// Linux servers (rrweb/shim/os.ts reports linux): XDG data home
export const localDataDir = async () => `${await call<string>('__rr_home')}/.local/share`;
