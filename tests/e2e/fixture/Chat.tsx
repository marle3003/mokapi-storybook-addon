import { useEffect, useState } from 'react';

interface ChatProps {
  path?: string;
  /** A frame the component sends as soon as the socket is open. */
  send?: string;
}

export function Chat({ path = '/rooms/room1', send }: ChatProps) {
  const [received, setReceived] = useState<string[]>([]);

  useEffect(() => {
    const socket = new WebSocket(`wss://chat.example.com${path}`);
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('open', () => {
      if (send !== undefined) socket.send(send);
    });
    socket.addEventListener('message', ({ data }) => {
      const text = typeof data === 'string' ? data : `binary frame of ${(data as ArrayBuffer).byteLength} bytes`;
      setReceived((messages) => [...messages, text]);
    });
    return () => socket.close();
  }, [path, send]);

  return <ul data-testid="chat">{received.map((text, index) => <li key={index}>{text}</li>)}</ul>;
}
