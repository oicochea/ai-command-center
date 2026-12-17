'use strict';
// Shows alerts as Windows toast notifications using PowerShell's built-in WinRT access.
// No packages, no network: the toast is created locally. On other systems, or with
// "alerts": { "notify": "log" } in config.json, alerts are only logged.
const { spawn } = require('child_process');

const POWERSHELL_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';
const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

function toastScript(title, body, launchUrl) {
  // XML-escaping removes every single quote, so the PowerShell single-quoted string is safe.
  const doc = `<toast activationType="protocol" launch="${xml(launchUrl)}"><visual><binding template="ToastGeneric"><text>${xml(title)}</text><text>${xml(body)}</text></binding></visual></toast>`;
  return [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
    `$x.LoadXml('${doc}')`,
    '$t = [Windows.UI.Notifications.ToastNotification]::new($x)',
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${POWERSHELL_APP_ID}').Show($t)`
  ].join('\n');
}

function mode(config) {
  const m = process.env.ACC_NOTIFY || (config.alerts && config.alerts.notify) || 'toast';
  if (m === 'toast' && process.platform !== 'win32') return 'log';
  return ['toast', 'log', 'off'].includes(m) ? m : 'log';
}

// Returns a promise that resolves to { delivered, mode, error? }.
function notify(config, title, body) {
  const m = mode(config);
  if (m !== 'toast') return Promise.resolve({ delivered: false, mode: m });
  const launch = `http://127.0.0.1:${config.port || 4777}`;
  const encoded = Buffer.from(toastScript(title, body, launch), 'utf16le').toString('base64');
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ delivered: false, mode: m, error: 'timeout' }); }, 15000);
    child.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ delivered: false, mode: m, error: e.message }); });
    child.on('exit', (code) => { clearTimeout(timer); resolve(code === 0 ? { delivered: true, mode: m } : { delivered: false, mode: m, error: err.trim() || `exit ${code}` }); });
  });
}

module.exports = { notify, mode, toastScript };
