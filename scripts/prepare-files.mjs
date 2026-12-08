// Called only inside the existing Jenkins postbuild; no Jenkins job edits required.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
if (
    process.platform !== 'linux' ||
    !process.env.JENKINS_HOME ||
    resolve(process.env.WORKSPACE || '') !== process.cwd()
)
    throw Error('Run file storage preparation inside its Jenkins checkout.');
const directory = join(resolve(process.env.JENKINS_HOME), 'mycast-data/files');
await mkdir(directory, { recursive: true, mode: 0o750 });
let env = await readFile('.env', 'utf8');
for (const [key, value] of Object.entries({
    FILE_DIR: directory,
    FILE_MAX_BYTES: '262144000',
    FILE_USER_BYTES_PER_SECOND: '1048576',
    FILE_MAX_CONCURRENT: '3',
    TRANSFER_LINK_MBPS: '90',
    TRANSFER_ADAPTIVE_ENABLED: 'true',
    FILE_DOWNLOAD_USER_BYTES_PER_SECOND: '2097152',
    FILE_DOWNLOAD_TOTAL_BYTES_PER_SECOND: '5242880',
    FILE_STORAGE_BYTES: '2147483648',
    FILE_RETENTION_SECONDS: '3600',
}))
    if (!new RegExp('^\\s*' + key + '\\s*=', 'm').test(env))
        env += '\n' + key + '=' + JSON.stringify(value);
await writeFile('.env', env + '\n', { mode: 0o600 });
console.log('Persistent file attachment storage prepared.');
