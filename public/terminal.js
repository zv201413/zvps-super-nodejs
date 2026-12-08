const screen = document.querySelector('#screen');
const status = document.querySelector('#status');
const terminal = new Terminal({
  cursorBlink: true,
  fontFamily: '"IBM Plex Mono", monospace',
  theme: { background: '#11151d', foreground: '#d4dbea', selectionBackground: '#394866' },
});
const fit = new FitAddon.FitAddon();
terminal.loadAddon(fit);
terminal.open(screen);
fit.fit();

const endpoint = new URL('ws', location.href);
endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
const socket = new WebSocket(endpoint);
function send(message) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}
function resize() {
  fit.fit();
  send({ type: 'resize', cols: terminal.cols, rows: terminal.rows });
}
const observer = new ResizeObserver(resize);
observer.observe(screen);

socket.addEventListener('open', () => {
  status.textContent = '已连接';
  resize();
  terminal.focus();
});
socket.addEventListener('message', (event) => terminal.write(event.data));
socket.addEventListener('close', () => {
  status.textContent = '已断开 · 刷新可重连';
  observer.disconnect();
});
terminal.onData((data) => send({ type: 'input', data }));
