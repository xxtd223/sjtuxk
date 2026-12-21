import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.DASHBOARD_PORT || 4173);
const HOST = '127.0.0.1';
const CONFIG = process.env.MONITOR_CONFIG || path.join(HERE, 'monitor.config.json');
const STATE = process.env.MONITOR_STATE || path.join(HERE, 'monitor-state.json');
const LOG = process.env.MONITOR_LOG || path.join(HERE, 'monitor.log');
let child = null;
let launchedPid = null;

function jsonFile(file, fallback) { try { const text = fs.readFileSync(file, 'utf8'); return JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text); } catch { return fallback; } }
function tail(file, maxBytes = 80_000) {
  try { const fd = fs.openSync(file, 'r'); const size = fs.fstatSync(fd).size; const len = Math.min(size, maxBytes); const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, size-len); fs.closeSync(fd); return buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-180); } catch { return []; }
}
const LOCK = path.join(HERE, 'monitor.lock');
function isPidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function clearStaleLock() {
  const lock = jsonFile(LOCK, null), pid = Number(lock?.pid);
  if (fs.existsSync(LOCK) && (!pid || !isPidAlive(pid))) {
    try { fs.unlinkSync(LOCK); } catch {}
    return true;
  }
  return false;
}
function monitorPid() {
  clearStaleLock();
  const lock = jsonFile(LOCK, null), lockPid = Number(lock?.pid);
  if (lockPid > 0) return lockPid;
  if (child && child.exitCode === null && !child.killed) return child.pid;
  return launchedPid > 0 ? launchedPid : null;
}
function monitorRunning() {
  return isPidAlive(monitorPid());
}
function stopMonitorProcess(pid) {
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (error, stdout, stderr) => {
        if (error && !String(stderr || error.message).includes('not found')) return reject(error);
        resolve();
      });
      return;
    }
    try { process.kill(pid, 'SIGINT'); resolve(); } catch (e) { if (e.code === 'ESRCH') resolve(); else reject(e); }
  });
}
function status() {
  const state = jsonFile(STATE, {}), config = jsonFile(CONFIG, { courses: [] }), running = monitorRunning();
  return { running, pid: running ? monitorPid() : null, state, courses: Array.isArray(config.courses) ? config.courses : [], log: tail(LOG), configPath: path.basename(CONFIG), refreshedAt: Date.now() };
}
function sendJson(res, code, data) { res.writeHead(code, {'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify(data)); }
function readBody(req, limit = 64_000) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; if (Buffer.byteLength(body) > limit) { reject(new Error('请求内容过大')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('JSON 格式无效')); } });
    req.on('error', reject);
  });
}
function validConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Array.isArray(input.courses)) throw new Error('配置必须包含 courses 数组');
  const seen = new Set();
  const courses = input.courses.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`第 ${i + 1} 门课程格式无效`);
    const bjmc = typeof raw.bjmc === 'string' ? raw.bjmc.trim() : '';
    if (!bjmc || bjmc.length > 100 || /[\r\n]/.test(bjmc)) throw new Error(`第 ${i + 1} 门课程代码必填且不能超过 100 字符`);
    if (seen.has(bjmc)) throw new Error(`课程代码重复：${bjmc}`);
    seen.add(bjmc);
    const course = { ...raw, bjmc };
    if (course.name != null && typeof course.name !== 'string') throw new Error(`${bjmc}：课程名称必须为文本`);
    for (const key of ['campus', 'time']) if (course[key] != null && typeof course[key] !== 'string') throw new Error(`${bjmc}：${key} 必须为文本`);
    if (course.teachers != null && (!Array.isArray(course.teachers) || course.teachers.some(x => typeof x !== 'string'))) throw new Error(`${bjmc}：教师须为文本列表`);
    if (course.allowFallback != null && typeof course.allowFallback !== 'boolean') throw new Error(`${bjmc}：allowFallback 必须为布尔值`);
    if (course.lx != null && typeof course.lx !== 'string') throw new Error(`${bjmc}：lx 必须为文本`);
    return course;
  });
  return { ...input, courses };
}
async function replaceConfig(config) {
  const temp = `${CONFIG}.${process.pid}.tmp`, backup = `${CONFIG}.${process.pid}.bak`;
  fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { encoding:'utf8', flag:'wx' });
  let movedOriginal = false;
  try {
    JSON.parse(fs.readFileSync(temp, 'utf8'));
    try { fs.renameSync(CONFIG, backup); movedOriginal = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    fs.renameSync(temp, CONFIG);
    if (movedOriginal) fs.unlinkSync(backup);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch {}
    if (movedOriginal && fs.existsSync(backup)) { try { fs.renameSync(backup, CONFIG); } catch {} }
    throw e;
  }
}
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET' && req.url === '/api/status') return sendJson(res, 200, status());
  if (req.method === 'GET' && req.url === '/') { res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}); return fs.createReadStream(path.join(HERE,'dashboard.html')).pipe(res); }
  if (req.method === 'POST' && req.url === '/api/log/clear') {
    if (monitorRunning()) return sendJson(res, 409, { error:'监控正在运行，请先停止监控再清空日志。' });
    try {
      fs.writeFileSync(LOG, '', { encoding:'utf8', flag:'w' });
      return sendJson(res, 200, { ok:true, message:'日志已清空' });
    } catch (e) { return sendJson(res, 500, { error:`清空日志失败：${e.message}` }); }
  }
  if (req.method === 'PUT' && req.url === '/api/config') {
    try {
      if (monitorRunning()) return sendJson(res, 409, { error:'监控正在运行。请先停止监控，再修改课程配置。' });
      const body = await readBody(req);
      const current = jsonFile(CONFIG, null);
      if (!current) return sendJson(res, 500, { error:'无法读取现有配置，已拒绝覆盖。请先检查 monitor.config.json。' });
      const incoming = validConfig(body);
      const next = validConfig({ ...current, ...incoming });
      await replaceConfig(next);
      return sendJson(res, 200, { ok:true, courses:next.courses });
    } catch (e) { return sendJson(res, 400, { error:e.message || '配置保存失败' }); }
  }
  if (req.method === 'POST' && req.url === '/api/start') {
    if (monitorRunning()) { res.writeHead(409); return res.end('监控已在运行'); }
    try {
      const { mode } = await readBody(req, 1024);
      if (!['normal','crazy','dry'].includes(mode)) { res.writeHead(400); return res.end('无效模式'); }
      clearStaleLock();
      if (fs.existsSync(LOCK)) { res.writeHead(409); return res.end('检测到正在运行的监控实例，请先停止它。'); }
      const args = [path.join(HERE,'monitor.mjs'), ...(mode === 'crazy' ? ['-crz'] : mode === 'dry' ? ['--dry'] : [])];
      child = spawn(process.execPath, args, { cwd: HERE, stdio: 'ignore', windowsHide: true, env: process.env });
      launchedPid = child.pid;
      child.on('exit', () => { child = null; });
      return sendJson(res, 202, { ok:true, pid:child.pid });
    } catch (e) { return sendJson(res, 400, { error:e.message }); }
  }
  if (req.method === 'POST' && req.url === '/api/stop') {
    const pid = monitorPid();
    if (!pid || !monitorRunning()) { res.writeHead(409); return res.end('没有检测到正在运行的监控进程。'); }
    try {
      await stopMonitorProcess(pid);
      child = null;
      const deadline = Date.now() + 3000;
      while (isPidAlive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
      if (!isPidAlive(pid)) clearStaleLock();
      return sendJson(res, 202, { ok:true, pid, message:'已停止监控' });
    } catch (e) { return sendJson(res, 500, { error:`停止监控失败：${e.message}` }); }
  }
  res.writeHead(404); res.end('Not found');
});
server.listen(PORT, HOST, () => console.log(`SJTU dashboard: http://${HOST}:${PORT}`));
