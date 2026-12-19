import { ws } from 'msw';
import { Chat } from './Chat';

// Plain MSW: the handler plays the server, the component talks to it like to a real chat.
const chat = ws.link('wss://chat.example.com/*');

const serverSends = (data: string | ArrayBuffer) =>
  chat.addEventListener('connection', ({ client }) => client.send(data));

const welcome = JSON.stringify({ type: 'welcome', text: 'Hi' });

// The Chat contract is not the story's default API (the preview names the Profile API).
export default { title: 'Chat', component: Chat, parameters: { mokapi: { api: 'Chat API' } } };

export const ValidServerMessage = { parameters: { msw: { handlers: [serverSends(welcome)] } } };

// The contract requires `text`.
export const InvalidServerMessage = {
  parameters: { msw: { handlers: [serverSends(JSON.stringify({ type: 'welcome' }))] } },
};

export const ValidClientMessage = {
  args: { send: JSON.stringify({ text: 'Hi' }) },
  parameters: { msw: { handlers: [chat.addEventListener('connection', () => {})] } },
};

// `text` has to be a string.
export const InvalidClientMessage = {
  args: { send: JSON.stringify({ text: 42 }) },
  parameters: { msw: { handlers: [chat.addEventListener('connection', () => {})] } },
};

export const NotInContract = {
  args: { path: '/lobby' },
  parameters: { msw: { handlers: [serverSends(welcome)] } },
};

export const BinaryFrame = {
  parameters: { msw: { handlers: [serverSends(new Uint8Array([1, 2, 3]).buffer)] } },
};

export const ErrorInvalidClientMessage = {
  args: { send: JSON.stringify({ text: 42 }) },
  parameters: { mokapi: { test: 'error' }, msw: { handlers: [chat.addEventListener('connection', () => {})] } },
};
