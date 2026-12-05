const STORAGE_KEY = 'denkar.chat.history.v1';
const LEGACY_STORAGE_KEY = 'nova.chat.history.v1';
const MAX_CONVERSATIONS = 16;
const MAX_STORED_MESSAGES = 16;
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const elements = {
  sidebar: $('#sidebar'),
  sidebarScrim: $('#sidebarScrim'),
  conversationList: $('#conversationList'),
  chatCount: $('#chatCount'),
  welcome: $('#welcomeScreen'),
  messageList: $('#messageList'),
  typing: $('#typingRow'),
  input: $('#messageInput'),
  form: $('#chatForm'),
  send: $('#sendButton'),
  charCount: $('#charCount'),
  search: $('#chatSearch'),
  connection: $('#connectionPill'),
  connectionLabel: $('#connectionLabel'),
  preview: $('#previewBanner'),
  model: $('#modelName'),
  exportButton: $('#exportButton'),
  clearButton: $('#clearButton'),
  toastRegion: $('#toastRegion'),
};

let conversations = loadConversations();
let activeId = null;
let busy = false;
let toastTimer;
let inFlightController = null;

function loadConversations() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem(LEGACY_STORAGE_KEY) ?? '[]';
    const parsed = JSON.parse(saved);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((chat) => chat && typeof chat.id === 'string' && Array.isArray(chat.messages))
      .slice(0, MAX_CONVERSATIONS)
      .map((chat) => ({
        id: chat.id,
        title: typeof chat.title === 'string' ? chat.title.slice(0, 80) : 'New conversation',
        updatedAt: Number(chat.updatedAt) || Date.now(),
        messages: chat.messages.filter((message) => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
          .slice(-MAX_STORED_MESSAGES).map((message) => ({ role: message.role, content: message.content.slice(0, 6000) })),
      }));
  } catch {
    return [];
  }
}

function saveConversations() {
  conversations.sort((a, b) => b.updatedAt - a.updatedAt);
  conversations = conversations.slice(0, MAX_CONVERSATIONS);
  for (const chat of conversations) {
    chat.messages = chat.messages.slice(-MAX_STORED_MESSAGES).map((message) => ({
      role: message.role,
      content: message.content.slice(0, 6000),
    }));
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(conversations));
  } catch {
    showToast('Your browser storage is full. Export a chat before starting another.');
  }
  renderConversationList();
  updateActions();
}

function activeConversation() {
  return conversations.find((chat) => chat.id === activeId) || null;
}

function escapeHTML(value) {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function formatInline(text) {
  let escaped = escapeHTML(text);
  escaped = escaped.replace(/`([^`]+)`/g, '<code>$1</code>');
  escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  escaped = escaped.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  escaped = escaped.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return escaped;
}

function renderMarkdown(text) {
  const lines = text.split('\n');
  const output = [];
  let inCode = false;
  let codeLines = [];
  let listType = null;
  let listItems = [];
  const flushList = () => {
    if (!listType) return;
    output.push(`<${listType}>${listItems.map((item) => `<li>${formatInline(item)}</li>`).join('')}</${listType}>`);
    listType = null;
    listItems = [];
  };
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      if (inCode) {
        output.push(`<pre><code>${escapeHTML(codeLines.join('\n'))}</code></pre>`);
        codeLines = [];
      }
      flushList();
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const unordered = line.match(/^\s*[-*]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      const kind = unordered ? 'ul' : 'ol';
      if (listType && listType !== kind) flushList();
      listType = kind;
      listItems.push((unordered || ordered)[1]);
      continue;
    }
    flushList();
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      const level = Math.min(heading[1].length + 1, 4);
      output.push(`<h${level}>${formatInline(heading[2])}</h${level}>`);
    } else if (line.trim() === '') {
      output.push('<br>');
    } else {
      output.push(`<p>${formatInline(line)}</p>`);
    }
  }
  flushList();
  if (inCode) output.push(`<pre><code>${escapeHTML(codeLines.join('\n'))}</code></pre>`);
  return output.join('');
}

function renderConversationList() {
  const term = elements.search.value.trim().toLowerCase();
  const visible = conversations.filter((chat) => chat.title.toLowerCase().includes(term));
  elements.chatCount.textContent = String(conversations.length);
  elements.conversationList.replaceChildren();
  if (!visible.length) {
    const empty = document.createElement('p');
    empty.className = 'history-empty';
    empty.textContent = conversations.length ? 'No matching chats' : 'Your chats will show up here';
    elements.conversationList.append(empty);
    return;
  }
  const todayLabel = document.createElement('div');
  todayLabel.className = 'history-group-label';
  todayLabel.textContent = 'RECENT';
  elements.conversationList.append(todayLabel);
  for (const chat of visible) {
    const row = document.createElement('div');
    row.className = `history-row${chat.id === activeId ? ' active' : ''}`;
    const button = document.createElement('button');
    button.className = 'history-item';
    button.type = 'button';
    button.title = chat.title;
    button.addEventListener('click', () => selectConversation(chat.id));
    const icon = document.createElement('span');
    icon.className = 'history-item-icon';
    icon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5 7.8 7.8 0 0 1-3.2-.7L4 20l1.7-4.3a7.5 7.5 0 1 1 14.3-4.2Z"/></svg>';
    const title = document.createElement('span');
    title.className = 'history-title';
    title.textContent = chat.title;
    button.append(icon, title);
    const remove = document.createElement('button');
    remove.className = 'history-remove';
    remove.type = 'button';
    remove.setAttribute('aria-label', `Delete ${chat.title}`);
    remove.title = 'Delete chat';
    remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14m-9 0V5h4v2m3 0-.6 12H7.6L7 7m3 4v5m4-5v5"/></svg>';
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      deleteConversation(chat.id);
    });
    row.append(button, remove);
    elements.conversationList.append(row);
  }
}

function createMessageElement(message, index) {
  const row = document.createElement('article');
  row.className = `message-row ${message.role}`;
  const avatar = document.createElement('div');
  avatar.className = message.role === 'assistant' ? 'assistant-avatar' : 'user-avatar';
  if (message.role === 'assistant') {
    avatar.innerHTML = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16 2.8 19.4 12.6 29.2 16l-9.8 3.4L16 29.2l-3.4-9.8L2.8 16l9.8-3.4L16 2.8Z"/><circle cx="16" cy="16" r="3.1"/></svg>';
  } else {
    avatar.textContent = 'Y';
  }
  const content = document.createElement('div');
  content.className = 'message-content';
  const author = document.createElement('div');
  author.className = 'message-author';
  author.textContent = message.role === 'assistant' ? 'Denkar' : 'You';
  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';
  if (message.role === 'assistant') bubble.innerHTML = renderMarkdown(message.content);
  else bubble.textContent = message.content;
  content.append(author, bubble);
  if (message.role === 'assistant') {
    const actions = document.createElement('div');
    actions.className = 'message-actions';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'message-action';
    copy.setAttribute('aria-label', 'Copy response');
    copy.title = 'Copy response';
    copy.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg><span>Copy</span>';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(message.content);
        showToast('Copied to clipboard');
      } catch {
        showToast('Couldn’t copy this response');
      }
    });
    actions.append(copy);
    if (index === activeConversation()?.messages.length - 1 && !busy) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'message-action';
      retry.setAttribute('aria-label', 'Regenerate response');
      retry.title = 'Regenerate response';
      retry.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 9a7 7 0 0 1 11.6-2L20 12M4 12l2.4 5A7 7 0 0 0 18 15"/></svg><span>Regenerate</span>';
      retry.addEventListener('click', regenerateLastAnswer);
      actions.append(retry);
    }
    content.append(actions);
  }
  row.append(avatar, content);
  return row;
}

function renderMessages() {
  const chat = activeConversation();
  const messages = chat?.messages || [];
  elements.welcome.hidden = messages.length > 0;
  elements.messageList.replaceChildren(...messages.map(createMessageElement));
  elements.typing.hidden = !busy;
  requestAnimationFrame(() => {
    const scroller = $('#chatScrollArea');
    scroller.scrollTop = scroller.scrollHeight;
  });
  updateActions();
}

function updateActions() {
  const hasMessages = Boolean(activeConversation()?.messages.length);
  elements.exportButton.disabled = !hasMessages;
  elements.clearButton.disabled = !hasMessages || busy;
  elements.send.disabled = busy || !elements.input.value.trim();
  elements.input.disabled = busy;
}

function selectConversation(id) {
  activeId = id;
  renderConversationList();
  renderMessages();
  closeSidebar();
  elements.input.focus();
}

function startNewChat() {
  if (busy) {
    inFlightController?.abort();
    busy = false;
  }
  activeId = null;
  elements.input.value = '';
  elements.input.style.height = 'auto';
  elements.search.value = '';
  renderConversationList();
  renderMessages();
  closeSidebar();
  updateCharCount();
  elements.input.focus();
}

function makeConversation(text) {
  const chat = {
    id: crypto.randomUUID(),
    title: text.trim().replace(/\s+/g, ' ').slice(0, 52) || 'New conversation',
    updatedAt: Date.now(),
    messages: [],
  };
  conversations.unshift(chat);
  activeId = chat.id;
  return chat;
}

function showToast(message) {
  elements.toastRegion.textContent = message;
  elements.toastRegion.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elements.toastRegion.classList.remove('visible'), 2600);
}

function updateCharCount() {
  const length = elements.input.value.length;
  elements.charCount.textContent = length > 5400 ? `${6000 - length} left` : '';
  elements.input.style.height = 'auto';
  elements.input.style.height = `${Math.min(elements.input.scrollHeight, 180)}px`;
  updateActions();
}

function setBusy(value) {
  busy = value;
  renderMessages();
  updateActions();
}

function setConnection(online, modelAvailable, model = 'qwen3:4b') {
  const ready = online && modelAvailable;
  elements.connection.classList.remove('connected', 'preview');
  elements.connection.classList.add(ready ? 'connected' : 'preview');
  elements.connectionLabel.textContent = ready ? 'Ready' : online ? 'Model missing' : 'Ollama offline';
  elements.preview.hidden = ready;
  const details = elements.preview.querySelector('span:last-child');
  const heading = document.createElement('strong');
  heading.textContent = online ? 'Model not installed' : 'Ollama is offline';
  const message = document.createElement('span');
  message.textContent = online
    ? ` Run “ollama pull ${model}” to get started.`
    : ' Start Ollama locally, then refresh this page.';
  details.replaceChildren(heading, message);
}

async function loadConfig() {
  try {
    const response = await fetch('/api/config', { credentials: 'same-origin' });
    if (response.status === 401) {
      window.location.assign('/');
      return;
    }
    if (!response.ok) throw new Error('Could not load configuration.');
    const config = await response.json();
    setConnection(config.online, config.modelAvailable, config.model);
    elements.model.textContent = `Denkar · ${config.model}`;
  } catch {
    setConnection(false, false);
  }
}

async function sendMessage(content, { retry = false } = {}) {
  const text = content.trim();
  if (!text || busy) return;
  let chat = activeConversation();
  if (!chat) chat = makeConversation(text);
  if (!retry) {
    chat.messages.push({ role: 'user', content: text });
    elements.input.value = '';
    updateCharCount();
  } else {
    while (chat.messages.length && chat.messages.at(-1).role === 'assistant') chat.messages.pop();
  }
  chat.updatedAt = Date.now();
  saveConversations();
  renderMessages();
  setBusy(true);
  const requestController = new AbortController();
  inFlightController = requestController;
  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: chat.messages.slice(-12) }),
      signal: requestController.signal,
    });
    const result = await response.json().catch(() => ({}));
    if (response.status === 401) {
      window.location.assign('/');
      return;
    }
    if (!response.ok) throw new Error(result.error || 'Your message could not be sent. Please try again.');
    if (!conversations.includes(chat)) return;
    chat.messages.push({ role: 'assistant', content: result.text });
    chat.updatedAt = Date.now();
    saveConversations();
    if (activeId === chat.id) renderMessages();
  } catch (error) {
    if (error.name !== 'AbortError' && conversations.includes(chat)) {
      chat.messages.push({ role: 'assistant', content: `I couldn’t complete that just now. ${error.message}` });
      chat.updatedAt = Date.now();
      saveConversations();
      if (activeId === chat.id) renderMessages();
    }
  } finally {
    if (inFlightController === requestController) {
      inFlightController = null;
      setBusy(false);
    }
  }
}

async function regenerateLastAnswer() {
  const chat = activeConversation();
  if (!chat?.messages.length || chat.messages.at(-1).role !== 'assistant') return;
  chat.messages.pop();
  await sendMessage(chat.messages.at(-1)?.content || '', { retry: true });
}

function deleteConversation(id) {
  const deleted = conversations.find((chat) => chat.id === id);
  conversations = conversations.filter((chat) => chat.id !== id);
  if (activeId === id) activeId = null;
  saveConversations();
  renderMessages();
  if (deleted) showToast('Chat deleted');
}

function clearActiveChat() {
  const chat = activeConversation();
  if (!chat) return;
  conversations = conversations.filter((item) => item.id !== chat.id);
  activeId = null;
  saveConversations();
  renderMessages();
  showToast('Chat cleared');
}

function exportCurrentChat() {
  const chat = activeConversation();
  if (!chat) return;
  const markdown = [`# ${chat.title}`, '', ...chat.messages.flatMap((message) => [
    `## ${message.role === 'assistant' ? 'Denkar' : 'You'}`, '', message.content, '',
  ])].join('\n');
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${chat.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'denkar-chat'}.md`;
  link.click();
  URL.revokeObjectURL(url);
  showToast('Chat exported');
}

function openSidebar() {
  elements.sidebar.classList.add('open');
  elements.sidebarScrim.classList.add('visible');
}

function closeSidebar() {
  elements.sidebar.classList.remove('open');
  elements.sidebarScrim.classList.remove('visible');
}

elements.form.addEventListener('submit', (event) => {
  event.preventDefault();
  sendMessage(elements.input.value);
});
elements.input.addEventListener('input', updateCharCount);
elements.input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    elements.form.requestSubmit();
  }
});
elements.search.addEventListener('input', renderConversationList);
$('#newChatButton').addEventListener('click', startNewChat);
$('#openSidebar').addEventListener('click', openSidebar);
$('#closeSidebar').addEventListener('click', closeSidebar);
elements.sidebarScrim.addEventListener('click', closeSidebar);
elements.clearButton.addEventListener('click', clearActiveChat);
elements.exportButton.addEventListener('click', exportCurrentChat);
$('#logoutButton').addEventListener('click', async () => {
  try {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
    window.location.assign('/');
  } catch {
    showToast('Could not sign out. Please refresh the page.');
  }
});
$('#suggestionGrid').addEventListener('click', (event) => {
  const button = event.target.closest('[data-prompt]');
  if (!button) return;
  elements.input.value = button.dataset.prompt;
  updateCharCount();
  elements.input.focus();
  elements.input.setSelectionRange(elements.input.value.length, elements.input.value.length);
});
document.addEventListener('keydown', (event) => {
  const isMac = navigator.platform.toUpperCase().includes('MAC');
  if ((isMac ? event.metaKey : event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    startNewChat();
  }
  if (event.key === '/' && document.activeElement !== elements.input && document.activeElement !== elements.search) {
    event.preventDefault();
    elements.search.focus();
  }
  if (event.key === 'Escape') closeSidebar();
});

renderConversationList();
renderMessages();
updateCharCount();
if (!localStorage.getItem(STORAGE_KEY) && localStorage.getItem(LEGACY_STORAGE_KEY)) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(conversations)); } catch { /* keep the original history if storage is full */ }
}
$('#newChatButton kbd').textContent = navigator.platform.toUpperCase().includes('MAC') ? '⌘ K' : 'Ctrl K';
loadConfig();
