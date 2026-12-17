// The player runs in the Chrome 73 WebView of LCB2K players, so it must stay plain ES5.
// Parses the player's files, and the inline scripts of its page, as ES5 and fails on
// anything newer (let, const, arrow functions, classes, template strings, async...).
// Usage: node tools/check-es5.js [file...]   (default: the player's files)
'use strict';
var fs = require('fs');
var path = require('path');
var acorn = require('acorn');

var root = path.join(__dirname, '..');
var defaults = ['player/player.js', 'player/sw.js', 'player/index.html', 'config.js'];
var files = process.argv.slice(2);
if (!files.length) files = defaults.map(function (f) { return path.join(root, f); });

var failed = 0;

function check(code, file, firstLine) {
  try {
    acorn.parse(code, { ecmaVersion: 5, sourceType: 'script' });
  } catch (e) {
    failed++;
    var line = e.loc ? e.loc.line + firstLine - 1 : '?';
    var col = e.loc ? e.loc.column + 1 : '?';
    console.error(path.relative(root, file) + ':' + line + ':' + col + ': not ES5: ' + e.message.replace(/ \(\d+:\d+\)$/, ''));
  }
}

files.forEach(function (file) {
  var text = fs.readFileSync(file, 'utf8');
  if (/\.html?$/.test(file)) {
    // Inline <script> blocks only; <script src> files are checked on their own.
    var re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    var m;
    while ((m = re.exec(text))) {
      var firstLine = text.slice(0, m.index + m[0].indexOf('>') + 1).split('\n').length;
      check(m[1], file, firstLine);
    }
  } else {
    check(text, file, 1);
  }
});

if (failed) {
  console.error(failed + ' file(s) or script block(s) are not ES5.');
  process.exit(1);
}
console.log('ES5 check passed: ' + files.map(function (f) { return path.relative(root, f); }).join(', '));
