// Writes a file through a temp file and a rename, so a crash or a full disk
// mid-write leaves the old file intact instead of a truncated one.
const fs = require('fs');

function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

module.exports = { writeFileAtomic };
