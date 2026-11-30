const $ = selector => document.querySelector(selector);
const state = { user: null, chats: [], activeChat: null, socket: null, loadingMessages: false, onlineUsers: new Set() };
const authView = $('#authView');
const appView = $('#appView');
const chatList = $('#chatList');
const messageList = $('#messageList');
const toast = $('#toast');
let registerMode = false;
let toastTimer;

async function api(url, options = {}) {
  const response = await fetch(url, { credentials: 'same-origin', ...options, headers: { ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'درخواست انجام نشد.');
  return data;
}
function notify(message) {
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}
function initials(name = '?') { return [...name.trim()].slice(0, 1).join('؟'); }
function showAuth() { authView.classList.remove('hidden'); appView.classList.add('hidden'); }
function showApp() { authView.classList.add('hidden'); appView.classList.remove('hidden'); }
function escapeHTML(value = '') { return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]); }
function formatTime(value) { return new Intl.DateTimeFormat('fa-IR', { hour: '2-digit', minute: '2-digit' }).format(new Date(value)); }
function formatDate(value) { return new Intl.DateTimeFormat('fa-IR', { month: 'short', day: 'numeric' }).format(new Date(value)); }

$('#authToggle').addEventListener('click', () => {
  registerMode = !registerMode;
  $('#authTitle').textContent = registerMode ? 'به جمع ما بپیوند' : 'خوش برگشتی';
  $('#authSubmit').textContent = registerMode ? 'ساخت حساب' : 'ورود به حساب';
  $('#authToggle').textContent = registerMode ? 'قبلاً حساب ساختی؟ وارد شو' : 'حساب نداری؟ ثبت‌نام کن';
  $('#displayNameWrap').classList.toggle('hidden', !registerMode);
  $('#password').autocomplete = registerMode ? 'new-password' : 'current-password';
  $('#authError').textContent = '';
});
$('#authForm').addEventListener('submit', async event => {
  event.preventDefault();
  $('#authError').textContent = '';
  $('#authSubmit').disabled = true;
  try {
    const body = { username: $('#username').value.trim(), password: $('#password').value };
    const result = await api(`/api/auth/${registerMode ? 'register' : 'login'}`, { method: 'POST', body: JSON.stringify(registerMode ? { ...body, displayName: $('#displayName').value.trim() } : body) });
    await boot(result.user);
  } catch (error) { $('#authError').textContent = error.message; }
  finally { $('#authSubmit').disabled = false; }
});

async function boot(user) {
  state.user = user;
  $('#myName').textContent = user.display_name;
  $('#myUsername').textContent = user.username;
  $('#myAvatar').textContent = initials(user.display_name);
  showApp();
  await loadChats();
  connectSocket();
}
async function loadChats() {
  const { chats } = await api('/api/chats');
  state.chats = chats;
  renderChats();
  if (state.activeChat) {
    const updated = chats.find(chat => String(chat.id) === String(state.activeChat.id));
    if (updated) state.activeChat = updated;
    renderChatHeader();
  }
}
function chatLabel(chat) {
  if (chat.type === 'group') return chat.title || 'گروه بدون نام';
  const other = (chat.members || [])[0];
  return other?.display_name || other?.username || 'گفتگوی خصوصی';
}
function chatPreview(chat) {
  if (!chat.last_message) return 'هنوز پیامی ندارید';
  return chat.last_message.body || '📎 فایل پیوست';
}
function renderChats() {
  const query = $('#searchChats').value.trim().toLowerCase();
  const chats = state.chats.filter(chat => `${chatLabel(chat)} ${(chat.members || []).map(x => x.username).join(' ')}`.toLowerCase().includes(query));
  chatList.innerHTML = chats.length ? chats.map(chat => `
    <button class="chat-item ${state.activeChat && String(state.activeChat.id) === String(chat.id) ? 'selected' : ''}" data-chat-id="${chat.id}">
      <span class="avatar">${escapeHTML(initials(chatLabel(chat)))}</span>
      <span class="chat-item-body"><span class="chat-item-top"><strong>${escapeHTML(chatLabel(chat))}</strong><time>${chat.last_message ? formatTime(chat.last_message.created_at) : ''}</time></span>
      <span class="chat-preview">${escapeHTML(chatPreview(chat))}</span></span>
    </button>`).join('') : '<div class="list-empty">هنوز گفتگویی نیست.<br/>یک گفتگوی تازه شروع کن!</div>';
  chatList.querySelectorAll('[data-chat-id]').forEach(button => button.addEventListener('click', () => openChat(button.dataset.chatId)));
}
async function openChat(chatId) {
  let chat = state.chats.find(item => String(item.id) === String(chatId));
  if (!chat) { await loadChats(); chat = state.chats.find(item => String(item.id) === String(chatId)); }
  if (!chat) return;
  state.activeChat = chat;
  renderChats();
  $('#emptyState').classList.add('hidden');
  $('#chatView').classList.remove('hidden');
  renderChatHeader();
  messageList.innerHTML = '<div class="loading">در حال دریافت پیام‌ها…</div>';
  try {
    const { messages } = await api(`/api/chats/${chat.id}/messages`);
    if (!state.activeChat || String(state.activeChat.id) !== String(chat.id)) return;
    messageList.innerHTML = '';
    messages.forEach(addMessage);
    scrollToBottom();
    state.socket?.emit('chat:join', String(chat.id));
  } catch (error) { messageList.innerHTML = `<div class="list-empty">${escapeHTML(error.message)}</div>`; }
}
function renderChatHeader() {
  if (!state.activeChat) return;
  const label = chatLabel(state.activeChat);
  $('#chatTitle').textContent = label;
  $('#chatAvatar').textContent = initials(label);
  const members = state.activeChat.members || [];
  if (state.activeChat.type === 'group') $('#chatSubtitle').textContent = `${members.length + 1} عضو`;
  else {
    const other = members[0];
    $('#chatSubtitle').textContent = other ? (state.onlineUsers.has(String(other.id)) ? 'آنلاین' : `@${other.username}`) : 'گفتگوی خصوصی';
  }
}
function addMessage(message) {
  if (messageList.querySelector(`[data-message-id="${message.id}"]`)) return;
  const mine = String(message.sender_id) === String(state.user.id);
  const row = document.createElement('article');
  row.className = `message-row ${mine ? 'mine' : ''}`;
  row.dataset.messageId = message.id;
  const attachment = message.attachment_url ? `<a class="attachment" href="${message.attachment_url}" target="_blank" rel="noopener">📎 ${escapeHTML(message.attachment_name || 'دریافت فایل')}</a>` : '';
  row.innerHTML = `<div class="message-bubble">${!mine && state.activeChat?.type === 'group' ? `<span class="sender-name">${escapeHTML(message.sender_name)}</span>` : ''}${message.body ? `<div class="message-text">${escapeHTML(message.body).replace(/\n/g, '<br>')}</div>` : ''}${attachment}<time>${formatTime(message.created_at)}${mine ? ' <span class="read-mark">✓</span>' : ''}</time></div>`;
  messageList.appendChild(row);
}
function scrollToBottom() { $('#messages').scrollTop = $('#messages').scrollHeight; }
function connectSocket() {
  if (state.socket) state.socket.disconnect();
  state.socket = io({ withCredentials: true });
  state.socket.on('connect', () => { $('#chatSubtitle').textContent = state.activeChat ? (state.activeChat.type === 'group' ? `${(state.activeChat.members || []).length + 1} عضو` : 'متصل') : 'آنلاین'; if (state.activeChat) state.socket.emit('chat:join', String(state.activeChat.id)); });
  state.socket.on('connect_error', () => notify('اتصال زنده قطع شد؛ دوباره تلاش می‌کنیم.'));
  state.socket.on('message:new', message => {
    if (state.activeChat && String(message.chat_id) === String(state.activeChat.id)) { addMessage(message); scrollToBottom(); }
    loadChats().catch(() => {});
  });
  state.socket.on('presence', event => {
    if (event.online) state.onlineUsers.add(String(event.userId)); else state.onlineUsers.delete(String(event.userId));
    renderChatHeader();
  });
}
$('#composer').addEventListener('submit', event => {
  event.preventDefault();
  const body = $('#messageInput').value.trim();
  if (!body || !state.activeChat || !state.socket?.connected) return;
  $('#sendButton').disabled = true;
  state.socket.emit('message:send', { chatId: String(state.activeChat.id), body }, response => {
    $('#sendButton').disabled = false;
    if (response?.error) notify(response.error);
    else { $('#messageInput').value = ''; $('#messageInput').focus(); }
  });
});
$('#messageInput').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); $('#composer').requestSubmit(); } });
$('#fileInput').addEventListener('change', async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file || !state.activeChat) return;
  const data = new FormData(); data.append('file', file);
  try { await api(`/api/chats/${state.activeChat.id}/upload`, { method: 'POST', body: data }); }
  catch (error) { notify(error.message); }
});
$('#searchChats').addEventListener('input', renderChats);
$('#refreshChats').addEventListener('click', () => loadChats().catch(error => notify(error.message)));
$('#logout').addEventListener('click', async () => { await api('/api/auth/logout', { method: 'POST' }).catch(() => {}); state.socket?.disconnect(); state.user = null; state.activeChat = null; showAuth(); });
$('#backToList').addEventListener('click', () => $('#chatView').classList.add('hidden'));

function openDirectDialog() { $('#dialogError').textContent = ''; $('#contactUsername').value = ''; $('#userResults').innerHTML = ''; $('#newChatDialog').showModal(); $('#contactUsername').focus(); }
$('#newChat').addEventListener('click', openDirectDialog);
$('#emptyNewChat').addEventListener('click', openDirectDialog);
let lookupTimer;
$('#contactUsername').addEventListener('input', () => {
  clearTimeout(lookupTimer);
  const q = $('#contactUsername').value.trim();
  if (q.length < 2) { $('#userResults').innerHTML = ''; return; }
  lookupTimer = setTimeout(async () => {
    try {
      const { users } = await api(`/api/users?q=${encodeURIComponent(q)}`);
      $('#userResults').innerHTML = users.length ? users.map(user => `<button type="button" class="user-result" data-username="${escapeHTML(user.username)}"><span class="avatar">${escapeHTML(initials(user.display_name))}</span><span><strong>${escapeHTML(user.display_name)}</strong><small>@${escapeHTML(user.username)}</small></span><b>+</b></button>`).join('') : '<p class="list-empty">کاربری پیدا نشد.</p>';
      $('#userResults').querySelectorAll('[data-username]').forEach(button => button.addEventListener('click', () => { $('#contactUsername').value = button.dataset.username; $('#userResults').innerHTML = ''; }));
    } catch (error) { $('#dialogError').textContent = error.message; }
  }, 250);
});
$('#startDirect').addEventListener('click', async () => {
  try {
    const { chatId } = await api('/api/chats/direct', { method: 'POST', body: JSON.stringify({ username: $('#contactUsername').value.trim().replace(/^@/, '') }) });
    $('#newChatDialog').close(); await loadChats(); await openChat(chatId);
  } catch (error) { $('#dialogError').textContent = error.message; }
});
$('#newGroup').addEventListener('click', () => { $('#groupError').textContent = ''; $('#groupDialog').showModal(); });
$('#createGroup').addEventListener('click', async () => {
  const usernames = $('#groupUsers').value.split(',').map(x => x.trim().replace(/^@/, '')).filter(Boolean);
  try {
    const { chatId } = await api('/api/chats/group', { method: 'POST', body: JSON.stringify({ title: $('#groupTitle').value.trim(), usernames }) });
    $('#groupDialog').close(); await loadChats(); await openChat(chatId);
  } catch (error) { $('#groupError').textContent = error.message; }
});

(async function init() {
  try { const { user } = await api('/api/auth/me'); await boot(user); }
  catch { showAuth(); }
})();
