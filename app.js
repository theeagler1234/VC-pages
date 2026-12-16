(() => {
  const CHUNK_SIZE = 48 * 1024;
  const MAX_CHUNK_TEXT_LENGTH = 70 * 1024;
  const ACK_TIMEOUT_MS = 30000;
  const $ = (selector) => document.querySelector(selector);

  const createButton = (text, className, onClick) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = text;
    button.addEventListener('click', onClick);
    return button;
  };

  const state = {
    peer: null,
    connection: null,
    localStream: null,
    call: null,
    incoming: new Map(),
    outgoing: new Map(),
    pendingAcks: new Map(),
  };

  const status = (text, connected = false) => {
    const element = $('#connection-status');
    element.textContent = text;
    element.classList.toggle('connected', connected);
  };

  const setMessage = (text) => { $('#connect-message').textContent = text; };

  const transferCard = (name, message, actions = []) => {
    const card = document.createElement('div');
    card.className = 'transfer-item';
    const details = document.createElement('div');
    details.className = 'transfer-details';
    const fileName = document.createElement('span');
    fileName.className = 'transfer-name';
    fileName.textContent = name;
    const transferStatus = document.createElement('span');
    transferStatus.className = 'transfer-status';
    transferStatus.textContent = message;
    details.append(fileName, transferStatus);
    card.append(details);
    if (actions.length) {
      const buttons = document.createElement('div');
      buttons.className = 'transfer-actions';
      actions.forEach((action) => buttons.append(action));
      card.append(buttons);
    }
    $('#transfer-list').prepend(card);
    return { card, transferStatus, details };
  };

  const showMessage = (text, sender, own = false) => {
    const message = document.createElement('article');
    message.className = `message${own ? ' own' : ''}`;
    const meta = document.createElement('span');
    meta.className = 'message-meta';
    meta.textContent = sender;
    const body = document.createElement('p');
    body.className = 'message-body';
    body.textContent = text;
    message.append(meta, body);
    $('#messages').append(message);
    $('#messages').scrollTop = $('#messages').scrollHeight;
  };

  const transmit = (message) => {
    if (!state.connection || !state.connection.open) {
      setMessage('Your peer is not connected. Rejoin the room to continue.');
      return false;
    }
    state.connection.send(message);
    return true;
  };

  const maybeGetMicrophone = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setMessage('This browser does not support microphone access. Text and file sharing are still available.');
      return;
    }
    try {
      state.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    } catch {
      setMessage('Microphone access was unavailable. You can still chat and share files.');
    }
  };

  const watchCall = (call) => {
    state.call = call;
    call.on('stream', (stream) => {
      $('#remote-audio').srcObject = stream;
      $('#remote-audio').play().catch(() => {
        setMessage('Your peer is connected. Tap the page if your browser requires an action to play audio.');
      });
    });
    call.on('close', () => {
      state.call = null;
      $('#remote-audio').srcObject = null;
    });
    call.on('error', () => setMessage('The voice connection had a problem. Text and file sharing may still work.'));
  };

  const answerCall = (call) => {
    watchCall(call);
    if (state.localStream) call.answer(state.localStream);
    else call.answer();
  };

  const connectPeer = (connection) => {
    if (state.connection && state.connection !== connection) {
      connection.close();
      return;
    }
    state.connection = connection;
    connection.on('open', () => {
      status('Connected', true);
      $('#chat-panel').hidden = false;
      setMessage('You are connected. Messages and files are sent directly to your peer.');
    });
    connection.on('data', handleData);
    connection.on('close', () => {
      status('Peer disconnected');
      setMessage('Your peer disconnected. You can wait for them to reconnect or leave this room.');
      state.connection = null;
      if (state.call) state.call.close();
      $('#remote-audio').srcObject = null;
      rejectPendingAcks('Peer disconnected');
    });
    connection.on('error', () => setMessage('The data connection had a problem. Try reconnecting to the room.'));
  };

  const rejectPendingAcks = (reason) => {
    for (const pending of state.pendingAcks.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    state.pendingAcks.clear();
  };

  const safeFileName = (name) => (name || 'shared-file')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .slice(0, 255) || 'shared-file';

  const formatBytes = (bytes) => {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
    let value = bytes;
    let index = -1;
    do { value /= 1024; index += 1; } while (value >= 1024 && index < units.length - 1);
    return `${value.toFixed(1)} ${units[index]}`;
  };

  const bytesToBase64 = (bytes) => {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  };

  const base64ToBytes = (value) => {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  };

  const awaitAck = (id, index) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pendingAcks.delete(id);
      reject(new Error('Transfer timed out waiting for the other peer.'));
    }, ACK_TIMEOUT_MS);
    state.pendingAcks.set(id, {
      index,
      resolve: () => { clearTimeout(timer); resolve(); },
      reject: (error) => { clearTimeout(timer); reject(error); },
      timer,
    });
  });

  const sendFile = async (id) => {
    const transfer = state.outgoing.get(id);
    if (!transfer || transfer.sending) return;
    transfer.sending = true;
    transfer.card.transferStatus.textContent = `Sending · ${formatBytes(transfer.file.size)}`;
    try {
      let index = 0;
      for (let offset = 0; offset < transfer.file.size; offset += CHUNK_SIZE) {
        const bytes = new Uint8Array(await transfer.file.slice(offset, offset + CHUNK_SIZE).arrayBuffer());
        const ack = awaitAck(id, index);
        if (!transmit({ type: 'file-chunk', id, index, data: bytesToBase64(bytes) })) {
          throw new Error('Connection closed during transfer.');
        }
        await ack;
        index += 1;
        transfer.card.transferStatus.textContent = `Sending · ${formatBytes(Math.min(offset + bytes.length, transfer.file.size))} of ${formatBytes(transfer.file.size)}`;
      }
      transmit({ type: 'file-end', id, chunks: index });
      transfer.card.transferStatus.textContent = 'Sent · waiting for peer confirmation';
    } catch (error) {
      transfer.card.transferStatus.textContent = error.message || 'Transfer failed.';
      state.outgoing.delete(id);
    }
  };

  const receiveOffer = (message) => {
    if (typeof message.id !== 'string' || typeof message.name !== 'string'
      || !Number.isSafeInteger(message.size) || message.size < 0 || state.incoming.has(message.id)) return;
    const incoming = {
      id: message.id,
      name: safeFileName(message.name),
      size: message.size,
      chunks: [],
      received: 0,
      expectedIndex: 0,
      writable: null,
      accepting: false,
      accepted: false,
    };
    const card = transferCard(`${incoming.name} · ${formatBytes(incoming.size)}`, 'Incoming file · choose where to save it', [
      createButton('Accept', 'button button-primary', async () => {
        if (incoming.accepting) return;
        incoming.accepting = true;
        try {
          if (typeof window.showSaveFilePicker === 'function') {
            const handle = await window.showSaveFilePicker({ suggestedName: incoming.name });
            incoming.writable = await handle.createWritable();
          }
          state.incoming.set(incoming.id, incoming);
          incoming.accepted = true;
          card.transferStatus.textContent = 'Receiving · 0%';
          card.card.querySelector('.transfer-actions')?.remove();
          if (!transmit({ type: 'file-accept', id: incoming.id })) throw new Error('Connection closed.');
        } catch (error) {
          incoming.accepting = false;
          incoming.accepted = false;
          state.incoming.delete(incoming.id);
          if (incoming.writable) await incoming.writable.abort().catch(() => {});
          if (error.name === 'AbortError') {
            card.transferStatus.textContent = 'Save cancelled';
            transmit({ type: 'file-reject', id: incoming.id });
          } else {
            card.transferStatus.textContent = 'Could not start saving this file.';
            transmit({ type: 'file-reject', id: incoming.id });
          }
        }
      }),
      createButton('Decline', 'button button-quiet', () => {
        card.transferStatus.textContent = 'Declined';
        card.card.querySelector('.transfer-actions')?.remove();
        state.incoming.delete(incoming.id);
        transmit({ type: 'file-reject', id: incoming.id });
      }),
    ]);
    incoming.card = card;
    state.incoming.set(incoming.id, incoming);
  };

  const completeIncoming = async (message) => {
    const incoming = state.incoming.get(message.id);
    if (!incoming) return;
    if (message.chunks !== incoming.expectedIndex || incoming.received !== incoming.size) {
      incoming.card.transferStatus.textContent = 'File transfer was incomplete.';
      if (incoming.writable) await incoming.writable.abort().catch(() => {});
      state.incoming.delete(incoming.id);
      transmit({ type: 'file-reject', id: incoming.id });
      return;
    }
    try {
      if (incoming.writable) {
        await incoming.writable.close();
      } else {
        const blob = new Blob(incoming.chunks, { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = incoming.name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
      incoming.card.transferStatus.textContent = `Received · ${formatBytes(incoming.size)}`;
      incoming.card.card.querySelector('.transfer-actions')?.remove();
      transmit({ type: 'file-done', id: incoming.id });
      state.incoming.delete(incoming.id);
    } catch {
      incoming.card.transferStatus.textContent = 'Could not finish saving the file.';
      if (incoming.writable) await incoming.writable.abort().catch(() => {});
      state.incoming.delete(incoming.id);
    }
  };

  const handleData = async (message) => {
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
    switch (message.type) {
      case 'chat':
        if (typeof message.text === 'string' && message.text.length <= 4000) showMessage(message.text, 'Peer');
        break;
      case 'file-offer':
        receiveOffer(message);
        break;
      case 'file-accept':
        sendFile(message.id);
        break;
      case 'file-reject': {
        const rejected = state.outgoing.get(message.id);
        if (rejected) {
          rejected.card.transferStatus.textContent = 'Peer declined the file';
          state.outgoing.delete(message.id);
        }
        break;
      }
      case 'file-chunk': {
        const incoming = state.incoming.get(message.id);
        if (!incoming || !incoming.accepted || !Number.isSafeInteger(message.index) || message.index !== incoming.expectedIndex
          || typeof message.data !== 'string' || message.data.length > MAX_CHUNK_TEXT_LENGTH) return;
        try {
          const bytes = base64ToBytes(message.data);
          if (bytes.length > CHUNK_SIZE || incoming.received + bytes.length > incoming.size) return;
          if (incoming.writable) await incoming.writable.write(bytes);
          else incoming.chunks.push(bytes);
          incoming.received += bytes.length;
          incoming.expectedIndex += 1;
          const percent = incoming.size ? Math.floor(incoming.received / incoming.size * 100) : 100;
          incoming.card.transferStatus.textContent = `Receiving · ${percent}%`;
          transmit({ type: 'file-ack', id: incoming.id, index: message.index });
        } catch {
          incoming.card.transferStatus.textContent = 'Could not receive file data.';
          if (incoming.writable) await incoming.writable.abort().catch(() => {});
          state.incoming.delete(incoming.id);
          transmit({ type: 'file-reject', id: incoming.id });
        }
        break;
      }
      case 'file-ack': {
        const pending = state.pendingAcks.get(message.id);
        if (pending && pending.index === message.index) {
          state.pendingAcks.delete(message.id);
          pending.resolve();
        }
        break;
      }
      case 'file-end':
        completeIncoming(message);
        break;
      case 'file-done': {
        const completed = state.outgoing.get(message.id);
        if (completed) {
          completed.card.transferStatus.textContent = `Delivered · ${formatBytes(completed.file.size)}`;
          state.outgoing.delete(message.id);
        }
        break;
      }
      default:
        break;
    }
  };

  const startPeer = async (roomCode) => {
    if (state.peer) return;
    if (typeof Peer === 'undefined') {
      status('Service unavailable');
      setMessage('PeerJS could not be loaded. Check your internet connection and reload the page.');
      return;
    }
    status('Requesting microphone');
    await maybeGetMicrophone();
    status('Connecting');
    let peer;
    try {
      peer = new Peer();
    } catch {
      status('Could not connect');
      setMessage('PeerJS could not start. Check your connection and try again.');
      return;
    }
    state.peer = peer;
    $('#leave-room').hidden = false;
    peer.on('open', (id) => {
      if (!roomCode) {
        $('#room-code-display').textContent = id;
        $('#room-share').hidden = false;
        status('Waiting for peer');
        setMessage('Share your room code with one person. Keep this page open while they join.');
        return;
      }
      connectPeer(peer.connect(roomCode, { reliable: true, serialization: 'json' }));
      if (state.localStream) watchCall(peer.call(roomCode, state.localStream));
    });
    peer.on('connection', connectPeer);
    peer.on('call', answerCall);
    peer.on('error', (error) => {
      if (error.type === 'peer-unavailable') {
        setMessage('That room code was not found. Check the code and try again.');
        peer.destroy();
        state.peer = null;
        if (state.localStream) state.localStream.getTracks().forEach((track) => track.stop());
        state.localStream = null;
      } else {
        setMessage(`Connection error: ${error.message || 'please try again.'}`);
      }
      status('Could not connect');
    });
  };

  const leaveRoom = () => {
    rejectPendingAcks('Room closed');
    state.incoming.forEach((incoming) => incoming.writable?.abort().catch(() => {}));
    state.incoming.clear();
    state.outgoing.clear();
    if (state.connection) state.connection.close();
    if (state.call) state.call.close();
    if (state.peer) state.peer.destroy();
    if (state.localStream) state.localStream.getTracks().forEach((track) => track.stop());
    state.peer = null;
    state.connection = null;
    state.call = null;
    state.localStream = null;
    $('#remote-audio').srcObject = null;
    $('#room-share').hidden = true;
    $('#chat-panel').hidden = true;
    $('#leave-room').hidden = true;
    $('#transfer-list').replaceChildren();
    $('#messages').replaceChildren();
    status('Not connected');
    setMessage('Allow microphone access when prompted to talk by voice. Text and files work without a microphone.');
  };

  $('#create-room').addEventListener('click', () => startPeer());
  $('#join-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const roomCode = $('#room-code').value.trim();
    if (roomCode) startPeer(roomCode);
  });
  $('#copy-code').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#room-code-display').textContent);
      $('#copy-code').textContent = 'Copied!';
      setTimeout(() => { $('#copy-code').textContent = 'Copy code'; }, 1800);
    } catch {
      setMessage('Copy was blocked by your browser. Select and copy the room code instead.');
    }
  });
  $('#message-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('#message-input');
    const text = input.value.trim();
    if (text && transmit({ type: 'chat', text })) {
      showMessage(text, 'You', true);
      input.value = '';
      input.focus();
    }
  });
  $('#file-input').addEventListener('change', (event) => {
    for (const file of event.target.files) {
      const id = (crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`);
      const card = transferCard(file.name, `Offer sent · ${formatBytes(file.size)}`);
      state.outgoing.set(id, { file, card, sending: false });
      if (!transmit({ type: 'file-offer', id, name: file.name, size: file.size })) {
        card.transferStatus.textContent = 'Not connected';
        state.outgoing.delete(id);
      }
    }
    event.target.value = '';
  });
  $('#mute-toggle').addEventListener('change', (event) => {
    state.localStream?.getAudioTracks().forEach((track) => { track.enabled = !event.target.checked; });
  });
  $('#leave-room').addEventListener('click', leaveRoom);
})();
