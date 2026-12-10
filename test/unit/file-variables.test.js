/**
 * Unit test: FILE VARIABLES — upload, persistence, profile isolation and payload retrieval.
 *
 * The payload is a stub only because a signed payload cannot be made in a unit test; the manifest is
 * a real `schema.variables` document, and every file goes through the real media store + data
 * controller. The assertions are about the contract a payload depends on: the bytes are on disk under
 * the profile's own directory, the data document holds only a reference, and a read resolves that
 * reference to an absolute path.
 *
 * Run with: node test/unit/file-variables.test.js
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const scratch = mkdtempSync(join(tmpdir(), 'ify-file-vars-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(join(scratch, 'files.db'));

const store = await import('../../src/profiles/store.js');
const { createProfilesController, flattenDeclarations } = await import('../../src/profiles/controller.js');
const { createDataController } = await import('../../src/data/index.js');
const media = await import('../../src/media/files.js');
const { createLocalServer } = await import('../../src/server.js');

const MANIFEST = {
  id: 'blsify',
  version: '1.0.0',
  engine: 'chromium',
  schema: {
    variables: {
      account: { email: { type: 'string' } },
      documents: {
        photo: { type: 'file', required: true, label: 'Applicant photo' },
        scan: { type: 'file', fileType: 'document', accept: 'application/pdf' }
      }
    }
  },
  pages: []
};

const payloads = {
  active: () => ({ ok: true, id: 'blsify', version: '1.0.0', keyId: 'KEY-1', record: { manifest: MANIFEST } })
};

/** The minimum a data read needs: one owner frame and its execution id. */
const sessions = {
  ownerFor: () => ({
    id: 'SESSION-TEST',
    executionId: 'EXEC-TEST-0001',
    localProfileId: null,
    url: 'https://example.test/apply'
  })
};
const readContext = {
  tabId: 1,
  frameId: 0,
  executionId: 'EXEC-TEST-0001',
  url: 'https://example.test/apply'
};

const controllers = new Map();
const dataFor = (profileId) => {
  if (!controllers.has(profileId)) {
    controllers.set(
      profileId,
      createDataController({
        payloads,
        storage: store.dataStore(profileId),
        sessions,
        files: media,
        profileId
      })
    );
  }
  return controllers.get(profileId);
};
const profiles = createProfilesController({ dataForProfile: dataFor });


const alpha = profiles.create({ gmail: 'alpha@gmail.com' }).profile;
const beta = profiles.create({ gmail: 'beta@gmail.com' }).profile;

// ---------------------------------------------------------------- [1] declaration
section(1, 'the manifest declaration becomes a file field');

const flat = flattenDeclarations(MANIFEST.schema.variables, null);
const photo = flat.find((entry) => entry.path === 'documents.photo');
const scan = flat.find((entry) => entry.path === 'documents.scan');

check(Boolean(photo && scan), 'both file declarations are listed');
check(photo?.editable === true, 'a file declaration is editable');
check(photo?.fileType === 'image', 'the absent preferred type defaults to image');
check(photo?.accept === '*/*', 'and every file type is accepted by default');
check(scan?.fileType === 'document', 'a declared preferred type is carried');
check(scan?.accept === 'application/pdf', 'and its accept hint is carried');


// ------------------------------------------------------------------- [2] upload
section(2, 'an upload is stored under the profile, with only a reference in the data document');

const photoBytes = Buffer.from('a-real-jpeg-payload');
const uploaded = await profiles.uploadFile(alpha.id, {
  path: 'documents.photo',
  name: 'C:\\Users\\owner\\Pictures\\applicant photo.jpg',
  mime: 'image/jpeg',
  data: photoBytes
});

check(uploaded.ok === true, 'the file upload is accepted', JSON.stringify(uploaded).slice(0, 180));
check(uploaded.file?.kind === 'file', 'the answer is a file reference');
check(uploaded.file?.name === 'applicant photo.jpg', 'the original display name is kept, without its path');
check(uploaded.file?.fileType === 'image', 'the default preferred type is stored with it');
check(uploaded.file?.path === undefined, 'the persisted reference carries no absolute path');

const alphaDir = media.filesDirectoryFor(alpha.id);
const storedPath = join(alphaDir, uploaded.file.stored);
check(existsSync(storedPath), 'the bytes exist in the profile directory', storedPath);
check(
  storedPath.startsWith(join(scratch, 'media', 'files', alpha.id)),
  'the directory is data/media/files/<profile-id>',
  storedPath
);
check(readFileSync(storedPath).equals(photoBytes), 'the stored bytes are the uploaded bytes');

const dataRow = db.get().prepare('SELECT value FROM profile_data WHERE profile_id = ?').get(alpha.id);
const storedDocument = JSON.parse(dataRow.value);
const reference = storedDocument.schema.variables.documents.photo;
check(reference.kind === 'file' && reference.stored === uploaded.file.stored, 'the data document holds the reference');
check(JSON.stringify(reference).includes('a-real-jpeg-payload') === false, 'never the file contents');

const afterUpload = profiles.variables(alpha.id).variables.find((entry) => entry.path === 'documents.photo');
check(afterUpload.configured === true && afterUpload.value.name === 'applicant photo.jpg', 'the Variables surface sees the upload');

// -------------------------------------------------------------- [3] payload read
section(3, 'a payload read resolves the reference to the actual stored file');

const read = await dataFor(alpha.id).get({ path: 'schema.variables.documents.photo', context: readContext });
check(read.ok === true, 'the declared file read succeeds', JSON.stringify(read).slice(0, 180));
check(read.value?.path === storedPath, 'the resolved value carries the absolute path', read.value?.path);
check(read.value?.name === 'applicant photo.jpg' && read.value?.size === photoBytes.length, 'with its name and size');
check(read.value?.stored === uploaded.file.stored, 'and the stored reference');
check(read.value?.dataUrl === undefined, 'a read that did not ask for bytes carries none (the panel wants a name)');

// THE PAYLOAD LEARNS THE BYTES, because a script in the page cannot open a local path and the upload is a
// multipart request the PAGE sends. The value carries a `dataUrl` the script turns into a File.
const payloadRead = await dataFor(alpha.id).get({
  path: 'schema.variables.documents.photo',
  context: readContext,
  bytes: true
});
check(payloadRead.ok === true, 'the payload read succeeds', JSON.stringify(payloadRead).slice(0, 180));
check(
  payloadRead.value?.dataUrl === `data:image/jpeg;base64,${photoBytes.toString('base64')}`,
  'and carries the bytes as a dataUrl with the stored mime type',
  String(payloadRead.value?.dataUrl).slice(0, 60)
);
check(payloadRead.value?.mime === 'image/jpeg', 'the mime type travels with them');
check(
  Buffer.from(String(payloadRead.value?.dataUrl).split(',')[1], 'base64').equals(photoBytes),
  'the dataUrl decodes to exactly the uploaded bytes'
);
check(payloadRead.value?.name === 'applicant photo.jpg', 'and the name the upload kept is still there');
check(payloadRead.value?.path === storedPath, 'the path stays, for a caller that can use it');

// A file a payload cannot carry is REFUSED BY NAME, never truncated and never sent as a path only.
const tooBig = media.resolveFile(alpha.id, reference, { bytes: true, limit: photoBytes.length - 1 });
check(tooBig.ok === false && tooBig.error === 'file_too_large', 'a file above the delivery limit is refused', JSON.stringify(tooBig));
check(tooBig.limit === photoBytes.length - 1 && tooBig.size === photoBytes.length, 'naming the size and the limit');

// THE CEILING IS ONE MEGABYTE, end to end: a file the Profiles page accepts is a file the payload can send.
section(3.2, 'one megabyte is the ceiling, for storage and for delivery');

check(
  media.FILE_LIMITS.bytes === 1024 * 1024 && media.FILE_LIMITS.deliver === 1024 * 1024,
  'both the stored file and the delivered file are capped at 1 MB',
  `${media.FILE_LIMITS.bytes} / ${media.FILE_LIMITS.deliver}`
);

const atCeiling = await profiles.uploadFile(alpha.id, {
  path: 'documents.scan',
  name: 'at-limit.pdf',
  mime: 'application/pdf',
  data: Buffer.alloc(1024 * 1024, 7)
});
check(atCeiling.ok === true, 'a file AT the ceiling is accepted', JSON.stringify(atCeiling).slice(0, 160));

const oversized = await profiles.uploadFile(alpha.id, {
  path: 'documents.scan',
  name: 'too-big.pdf',
  mime: 'application/pdf',
  data: Buffer.alloc(1024 * 1024 + 1, 7)
});
check(oversized.ok === false && oversized.error === 'file_too_large', 'one byte above it is refused', JSON.stringify(oversized).slice(0, 160));
check(oversized.limit === 1024 * 1024, 'naming the limit, so the surface can state it');
check(/1 MB/.test(String(oversized.message)), 'and stating it as 1 MB, not as a byte count', String(oversized.message));

// --------------------------------------------------------------- [3.5] upload route
section(3.5, 'the HTTP upload route accepts the file bytes and stores the reference');

const listener = createLocalServer({
  app: { profiles, authorizationGate: () => ({ ok: true }) },
  port: 0,
  log: { info() {}, warn() {}, problem() {}, error() {} }
}).listen(0, '127.0.0.1');
await new Promise((resolve) => listener.once('listening', resolve));
const base = `http://127.0.0.1:${listener.address().port}`;

const scanBytes = Buffer.from('%PDF-1.4 test scan');
const routeUpload = await fetch(
  `${base}/api/profiles/${alpha.id}/variables/file?path=documents.scan&name=scan.pdf&type=application%2Fpdf`,
  {
    method: 'POST',
    headers: { 'content-type': 'application/pdf' },
    body: scanBytes
  }
);
const routeBody = await routeUpload.json();
check(routeUpload.status === 200 && routeBody.ok === true, 'the binary upload route accepts the file', `${routeUpload.status} ${JSON.stringify(routeBody).slice(0, 160)}`);
check(routeBody.file?.name === 'scan.pdf' && routeBody.file?.fileType === 'document', 'with the declaration preferred type applied');
check(existsSync(join(alphaDir, routeBody.file.stored)), 'and the bytes are under the profile directory');

const routeRead = await dataFor(alpha.id).get({ path: 'schema.variables.documents.scan', context: readContext });
check(routeRead.ok === true && routeRead.value.path === join(alphaDir, routeBody.file.stored), 'a payload read resolves the route upload');
await new Promise((resolve) => listener.close(resolve));

// --------------------------------------------------------- [4] replacement/cleanup
section(4, 'replacing and clearing a file removes the bytes it replaced');

const secondBytes = Buffer.from('replacement-bytes');
const replaced = await profiles.uploadFile(alpha.id, {
  path: 'documents.photo',
  name: 'replacement.png',
  mime: 'image/png',
  data: secondBytes
});
check(replaced.ok === true, 'a replacement upload is accepted');
check(!existsSync(storedPath), 'the previous file is removed');
const replacementPath = join(alphaDir, replaced.file.stored);
check(existsSync(replacementPath), 'the replacement is stored');

const cleared = await profiles.removeVariable(alpha.id, 'documents.photo');
check(cleared.ok === true, 'the value can be cleared');
check(!existsSync(replacementPath), 'and clearing removes its file');

// -------------------------------------------------------- [5] profile isolation
section(5, 'two profiles never share a file directory');

const betaUpload = await profiles.uploadFile(beta.id, {
  path: 'documents.photo',
  name: 'applicant photo.jpg',
  mime: 'image/jpeg',
  data: Buffer.from('beta-bytes')
});
check(betaUpload.ok === true, 'profile B uploads the SAME name');
check(media.filesDirectoryFor(beta.id) !== media.filesDirectoryFor(alpha.id), 'the directories are different');
check(
  join(media.filesDirectoryFor(beta.id), betaUpload.file.stored) !==
    join(media.filesDirectoryFor(alpha.id), betaUpload.file.stored),
  'and the stored paths are different'
);
check(profiles.variables(alpha.id).variables.find((entry) => entry.path === 'documents.photo').configured === false, 'profile A is untouched');
check(profiles.variables(beta.id).variables.find((entry) => entry.path === 'documents.photo').value.name === 'applicant photo.jpg', 'profile B keeps its own');

// ------------------------------------------------------------ [6] restart/refusals
section(6, 'the reference survives a restart; missing files and wrong declarations are refused');

db.close();
db.open(join(scratch, 'files.db'));

const restarted = createDataController({
  payloads,
  storage: store.dataStore(beta.id),
  sessions,
  files: media,
  profileId: beta.id
});
const afterRestart = await restarted.get({ path: 'schema.variables.documents.photo', context: readContext });
check(afterRestart.ok === true, 'the value is readable after reopening the database');
check(afterRestart.value?.path === join(media.filesDirectoryFor(beta.id), betaUpload.file.stored), 'with the same resolved path');

const wrongType = await profiles.uploadFile(beta.id, {
  path: 'account.email',
  name: 'x.txt',
  mime: 'text/plain',
  data: Buffer.from('x')
});
check(wrongType.ok === false && wrongType.error === 'type_unsupported', 'a non-file declaration refuses an upload');

media.removeFile(beta.id, betaUpload.file);
const missing = await restarted.get({ path: 'schema.variables.documents.photo', context: readContext });
check(missing.ok === false && missing.error === 'data_missing', 'a deleted file is data_missing, not a stale path', missing.error);

const traversal = await profiles.uploadFile(beta.id, {
  path: 'documents.photo',
  name: '..\\..\\escape.txt',
  mime: 'text/plain',
  data: Buffer.from('safe')
});
check(traversal.ok === true && traversal.file.name === 'escape.txt', 'a path in a name becomes a plain filename');
check(existsSync(join(media.filesDirectoryFor(beta.id), traversal.file.stored)), 'and is stored inside the profile directory');

// --------------------------------------------------------------- [7] profile delete
section(7, 'deleting a profile deletes its uploaded files');

const betaDir = media.filesDirectoryFor(beta.id);
check(existsSync(betaDir), 'the profile directory exists before deletion');
const removed = profiles.remove(beta.id);
check(removed.ok === true, 'the unused profile is deleted');
check(!existsSync(betaDir), 'and its media directory goes with it');
check(profiles.variables(alpha.id).ok === true, 'the other profile is untouched');

db.close();
rmSync(scratch, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

