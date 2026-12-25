'use client';

import { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useChatStore, Message } from '@/store/chatStore';
import { useAuthStore } from '@/store/authStore';
import { useConnectionStore } from '@/store/connectionStore';
import { getWebSocketClient, connectIfAuthenticated } from '@/lib/ws/client';
import { EmojiPicker } from '@/components/EmojiPicker';
import { TypingIndicator } from '@/components/TypingIndicator';
import { MessageBubble, ThreadPanel } from '@/components/chat';
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';
import { useEmojiAutocomplete, EmojiAutocompleteDropdown } from '@/hooks/useEmojiAutocomplete';
import { useMessageShortcuts } from '@/hooks/useMessageShortcuts';
import { uploadFile, formatFileSize } from '@/lib/api/attachments';
import { useGroupStore } from '@/store/groupStore';
import { GroupInfoPanel } from '@/components/group/GroupInfoPanel';
import { toast } from '@/store/toastStore';
import { Avatar, Button, EmptyState, IconButton, Spinner } from '@/components/ui';

// Conversation ID prefixes
const SELF_CHAT_PREFIX = 'self_';
const GROUP_CHAT_PREFIX = 'group_';

export default function ConversationPage() {
  const params = useParams();
  const router = useRouter();
  const conversationId = params.conversationId as string;
  const [input, setInput] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const [peerTyping, setPeerTyping] = useState(false);
  const [groupTypingUsers, setGroupTypingUsers] = useState<{ userId: string; username: string }[]>([]);
  const [showReactionPickerForMessage, setShowReactionPickerForMessage] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [showGroupInfo, setShowGroupInfo] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const typingTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Get state from stores
  const user = useAuthStore((state) => state.user);
  const connectionStatus = useConnectionStore((state) => state.status);
  const allMessages = useChatStore((state) => state.messages);
  const conversations = useChatStore((state) => state.conversations);
  const addMessage = useChatStore((state) => state.addMessage);
  const activeThreadId = useChatStore((state) => state.activeThreadId);
  const openThread = useChatStore((state) => state.openThread);
  const closeThread = useChatStore((state) => state.closeThread);
  const addThreadReply = useChatStore((state) => state.addThreadReply);
  const updateThreadReplyStatus = useChatStore((state) => state.updateThreadReplyStatus);
  const threads = useChatStore((state) => state.threads);
  const selectedMessageId = useChatStore((state) => state.selectedMessageId);
  const selectMessage = useChatStore((state) => state.selectMessage);

  // Check conversation type (declared before the group-store selectors below,
  // which reference groupId synchronously during render).
  const isSelfChat = conversationId.startsWith(SELF_CHAT_PREFIX);
  const isGroupChat = conversationId.startsWith(GROUP_CHAT_PREFIX);
  const groupId = isGroupChat ? conversationId.slice(GROUP_CHAT_PREFIX.length) : null;

  // Group store
  const groupDetails = useGroupStore((state) => groupId ? state.getGroup(groupId) : undefined);
  const groupMembers = useGroupStore((state) => groupId ? state.getMembers(groupId) : []);
  const fetchGroupDetails = useGroupStore((state) => state.fetchGroupDetails);
  const fetchGroupMembers = useGroupStore((state) => state.fetchMembers);

  // Emoji autocomplete hook
  const emojiAutocomplete = useEmojiAutocomplete();

  // Keyboard shortcuts
  const { registerShortcut, unregisterShortcut } = useKeyboardShortcuts();

  // Message keyboard shortcuts
  const messageShortcuts = useMessageShortcuts({
    enabled: true,
    onOpenThread: (messageId) => openThread(messageId),
    // Message edit is intentionally omitted: it has no server support, so no
    // edit affordance is offered to users (see MessageBubble actions).
    onAddReaction: (messageId) => {
      setShowReactionPickerForMessage(messageId);
    },
  });

  // Filter messages with useMemo to avoid infinite loop
  // Only show top-level messages (not thread replies)
  const messages = useMemo(
    () => allMessages.filter((m) => m.conversationId === conversationId && !m.parentMessageId),
    [allMessages, conversationId]
  );

  const conversation = useMemo(
    () => conversations.find((c) => c.id === conversationId),
    [conversations, conversationId]
  );

  // Get parent message and thread replies for thread panel
  const parentMessage = useMemo(
    () => (activeThreadId ? allMessages.find((m) => m.id === activeThreadId) : null),
    [activeThreadId, allMessages]
  );

  // Read from the `threads` map directly so the panel re-renders when replies are
  // added/reconciled (a getThreadReplies() call would be memoized on a stable
  // function reference and never see new replies).
  const threadReplies = useMemo(
    () => (activeThreadId ? threads[activeThreadId] || [] : []),
    [activeThreadId, threads]
  );

  // Connect to WebSocket on mount (only for non-self chats)
  useEffect(() => {
    if (!isSelfChat) {
      connectIfAuthenticated();

      // Join group if this is a group chat
      if (isGroupChat && groupId) {
        const client = getWebSocketClient();
        client.joinGroup(groupId);
        fetchGroupDetails(groupId).catch(() => {});
        // Ensure our Sender Keys group key exists and is distributed to the other
        // members over their pairwise 1:1 channels, so group messages are E2E.
        fetchGroupMembers(groupId)
          .then((members) => client.distributeSenderKey(groupId, members.map((m) => m.userId)))
          .catch(() => {});
      }
    }
  }, [isSelfChat, isGroupChat, groupId, fetchGroupDetails, fetchGroupMembers]);

  // Send read receipts for the peer's messages when a 1:1 conversation is viewed,
  // so the sender sees the 'read' status. (Self chats have no peer; group
  // read-receipts are a server-side no-op today.) Dedupe so we only ack each once.
  const readSentRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (isSelfChat || isGroupChat || !conversation) return;
    const ids = messages
      .filter((m) => m.senderId !== user?.id && m.status !== 'read')
      .map((m) => m.id)
      .filter((id) => !id.startsWith('pending') && !readSentRef.current.has(id));
    if (ids.length === 0) return;
    ids.forEach((id) => readSentRef.current.add(id));
    getWebSocketClient().markRead(conversationId, ids);
  }, [messages, isSelfChat, isGroupChat, conversationId, conversation, user?.id]);

  // Auto-scroll to bottom when messages change
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // When a thread opens in a 1:1 chat, fetch its existing replies. The server
  // answers with ThreadMessages, which the WS client decrypts and merges into the
  // store. Self chats are purely local; group threads are not wired up yet.
  useEffect(() => {
    if (!activeThreadId || isSelfChat || isGroupChat) return;
    getWebSocketClient().getThreadMessages(activeThreadId);
  }, [activeThreadId, isSelfChat, isGroupChat]);

  // Note: we intentionally do NOT pre-request a prekey bundle on open. Eagerly
  // establishing a session with no message to send consumes (and wastes) a
  // one-time prekey. Sessions are established lazily on the first send.

  // Register keyboard shortcuts
  useEffect(() => {
    registerShortcut({
      id: 'emoji-picker',
      keys: 'ctrl+shift+e',
      description: 'Toggle emoji picker',
      category: 'messaging',
      allowInInput: true,
      handler: () => setShowEmojiPicker((prev) => !prev),
    });

    registerShortcut({
      id: 'focus-input',
      keys: 'ctrl+i',
      description: 'Focus message input',
      category: 'general',
      allowInInput: false,
      handler: () => inputRef.current?.focus(),
    });

    registerShortcut({
      id: 'close-emoji',
      keys: 'escape',
      description: 'Close emoji picker',
      category: 'modals',
      allowInInput: true,
      handler: () => {
        if (showEmojiPicker) setShowEmojiPicker(false);
        if (emojiAutocomplete.isActive) emojiAutocomplete.close();
      },
    });

    return () => {
      unregisterShortcut('emoji-picker');
      unregisterShortcut('focus-input');
      unregisterShortcut('close-emoji');
    };
  }, [registerShortcut, unregisterShortcut, showEmojiPicker, emojiAutocomplete]);

  // Set input ref for emoji autocomplete
  useEffect(() => {
    emojiAutocomplete.setInputRef(inputRef.current);
  }, [emojiAutocomplete]);

  // Subscribe to typing indicators
  useEffect(() => {
    if (isSelfChat || !conversation) return;

    const client = getWebSocketClient();

    if (isGroupChat && groupId) {
      // Group typing indicators
      const unsubscribe = client.onGroupTyping((gId, userId, username, isTyping) => {
        if (gId === groupId && userId !== user?.id) {
          setGroupTypingUsers((prev) => {
            if (isTyping) {
              // Add user if not already in the list
              if (!prev.some((u) => u.userId === userId)) {
                return [...prev, { userId, username }];
              }
            } else {
              // Remove user
              return prev.filter((u) => u.userId !== userId);
            }
            return prev;
          });
        }
      });
      return unsubscribe;
    } else {
      // 1:1 typing indicators
      const unsubscribe = client.onTyping((userId, convId, isTyping) => {
        if (convId === conversationId && userId === conversation.recipientId) {
          setPeerTyping(isTyping);
        }
      });
      return unsubscribe;
    }
  }, [isSelfChat, isGroupChat, groupId, conversation, conversationId, user?.id]);

  // Auto-grow the message textarea to fit its content (capped by CSS max-height).
  const autoGrowInput = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  // Keep the textarea sized to its content (also handles programmatic clears/sets).
  useEffect(() => {
    autoGrowInput();
  }, [input, autoGrowInput]);

  // Handle typing indicator
  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
    emojiAutocomplete.handleInputChange(e);

    // Send typing indicator (debounced)
    if (!isSelfChat && connectionStatus === 'connected') {
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
      }

      const client = getWebSocketClient();

      if (isGroupChat && groupId) {
        // Group typing indicator
        client.sendGroupTypingStart(groupId);
        typingTimeoutRef.current = setTimeout(() => {
          client.sendGroupTypingStop(groupId);
        }, 2000);
      } else if (conversation) {
        // 1:1 typing indicator
        client.sendTypingStart(conversation.recipientId, conversationId);
        typingTimeoutRef.current = setTimeout(() => {
          if (conversation) {
            client.sendTypingStop(conversation.recipientId, conversationId);
          }
        }, 2000);
      }
    }
  }, [emojiAutocomplete, isSelfChat, isGroupChat, groupId, connectionStatus, conversation, conversationId]);

  // Handle emoji selection from picker
  const handleEmojiSelect = useCallback((emoji: string) => {
    setInput((prev) => prev + emoji);
    setShowEmojiPicker(false);
    inputRef.current?.focus();
  }, []);

  // Handle file upload
  const handleFileSelect = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !conversation) return;

    // 25MB limit
    if (file.size > 25 * 1024 * 1024) {
      alert('File too large. Maximum size is 25 MB.');
      return;
    }

    setIsUploading(true);
    try {
      const result = await uploadFile(file);

      // Add message with attachment
      addMessage({
        id: `file-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        conversationId,
        senderId: user?.id || '',
        content: '',
        timestamp: Date.now(),
        status: isSelfChat ? 'delivered' : 'sent',
        attachments: [{
          id: result.id,
          filename: result.filename,
          contentType: result.content_type,
          sizeBytes: result.size_bytes,
        }],
      });
    } catch (err) {
      console.error('Upload failed:', err);
      alert('Failed to upload file. Please try again.');
    } finally {
      setIsUploading(false);
      // Reset file input
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  }, [conversation, conversationId, user?.id, isSelfChat, addMessage]);

  const handleSend = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!input.trim() || isSending || !conversation) return;

    setIsSending(true);
    const content = input;
    setInput('');

    try {
      if (isSelfChat) {
        // For self-chat, just add the message locally
        addMessage({
          id: `self-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
          conversationId,
          senderId: user?.id || '',
          content,
          timestamp: Date.now(),
          status: 'delivered',
        });
      } else if (isGroupChat && groupId) {
        // For group chats, send plaintext through WebSocket.
        // The optimistic copy is reconciled with the server echo via localId.
        const localId = `pending-group-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        addMessage({
          id: localId,
          conversationId,
          senderId: user?.id || '',
          content,
          timestamp: Date.now(),
          status: 'sending',
        });
        const client = getWebSocketClient();
        await client.sendGroupMessage(groupId, content, localId);
      } else {
        // For 1:1 chats, send encrypted through WebSocket.
        // The optimistic copy is reconciled with the server ack via localId.
        const localId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        addMessage({
          id: localId,
          conversationId,
          senderId: user?.id || '',
          content,
          timestamp: Date.now(),
          status: 'sending',
        });
        const client = getWebSocketClient();
        await client.sendEncryptedMessage(
          conversation.recipientId,
          conversationId,
          content,
          localId
        );
      }
    } catch (error) {
      console.error('Failed to send message:', error);
      // Re-add the content to input on failure
      setInput(content);
      toast.error('Failed to send message');
    } finally {
      setIsSending(false);
    }
  };

  // Handle sending thread reply
  const handleSendThreadReply = useCallback(
    async (content: string, parentMessageId: string) => {
      if (!conversation) return;

      // Group thread replies would need Sender-Key encryption and are out of
      // scope for now. No-op (surface a toast) rather than sending plaintext or
      // crashing.
      // TODO(group-threads): encrypt + fan out group thread replies via Sender Keys.
      if (isGroupChat) {
        toast.error('Thread replies are not available in group chats yet');
        return;
      }

      const localId = `thread-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      const replyMessage: Message = {
        id: localId,
        conversationId,
        senderId: user?.id || '',
        content,
        timestamp: Date.now(),
        status: isSelfChat ? 'delivered' : 'sending',
        parentMessageId,
      };

      // Optimistic local add for both self and 1:1 chats.
      addThreadReply(parentMessageId, replyMessage);

      // Self-chat notes stay local; nothing to send.
      if (isSelfChat) return;

      // 1:1: encrypt + send over the WebSocket. The optimistic copy is reconciled
      // with the server-assigned id when the MessageSent ack arrives.
      try {
        await getWebSocketClient().sendThreadReply(
          parentMessageId,
          conversationId,
          conversation.recipientId,
          content,
          localId
        );
      } catch (error) {
        console.error('Failed to send thread reply:', error);
        updateThreadReplyStatus(parentMessageId, localId, 'failed');
        throw error;
      }
    },
    [conversation, conversationId, user?.id, isSelfChat, isGroupChat, addThreadReply, updateThreadReplyStatus]
  );

  const recipientName = conversation?.name || 'Chat';
  const isOnline = isSelfChat || connectionStatus === 'connected';
  const showGroupTyping = isGroupChat && groupTypingUsers.length > 0;
  const groupTypingText = showGroupTyping
    ? groupTypingUsers.length === 1
      ? `${groupTypingUsers[0].username} is typing...`
      : groupTypingUsers.length === 2
        ? `${groupTypingUsers[0].username} and ${groupTypingUsers[1].username} are typing...`
        : `${groupTypingUsers[0].username} and ${groupTypingUsers.length - 1} others are typing...`
    : '';

  return (
    <div className="flex h-full flex-col bg-dark-950">
      {/* Header */}
      <header className="flex items-center gap-4 border-b border-dark-700/50 px-6 py-4 bg-dark-900/30 backdrop-blur-xl">
        <div className="relative">
          {isSelfChat ? (
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-cyan-400 to-teal-500 font-semibold text-black text-lg shadow-lg shadow-cyan-500/20">
              <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
              </svg>
            </div>
          ) : isGroupChat ? (
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-purple-500 to-pink-500 font-semibold text-white text-lg shadow-lg shadow-purple-500/20">
              <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" />
              </svg>
            </div>
          ) : (
            <Avatar name={recipientName} size="lg" online={isOnline} />
          )}
        </div>
        <div
          className={`flex-1 min-w-0 ${isGroupChat ? 'cursor-pointer' : ''}`}
          onClick={isGroupChat ? () => setShowGroupInfo(true) : undefined}
        >
          <h1 className="font-semibold text-white text-lg truncate">{recipientName}</h1>
          <p className="text-sm text-slate-500">
            {isSelfChat
              ? 'Private notes, stored locally'
              : isGroupChat
                ? `${groupMembers.length || groupDetails?.memberCount || 0} members`
                : isOnline
                  ? 'Online'
                  : 'Connecting...'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {/* Encryption badge — all conversation types are now end-to-end
              encrypted: 1:1/self chats via the Double Ratchet, groups via
              Sender Keys. */}
          <div
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-green-500/10 border border-green-500/20"
            title={isGroupChat ? 'Group messages are end-to-end encrypted (Sender Keys)' : 'Messages are end-to-end encrypted'}
          >
            <svg className="w-3.5 h-3.5 text-green-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
            </svg>
            <span className="text-xs text-green-400 font-medium">Encrypted</span>
          </div>
          {/* Keyboard shortcuts hint */}
          <div className="hidden lg:flex items-center gap-1 px-2 py-1 rounded-lg bg-dark-800/50 text-slate-500 text-xs">
            <span>J/K to navigate</span>
            <span className="text-slate-600">|</span>
            <span>T for thread</span>
          </div>
          <IconButton
            aria-label="Search messages"
            title="Search messages"
            onClick={() => window.dispatchEvent(new CustomEvent('chai:open-search'))}
          >
            <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </IconButton>
          {isGroupChat && (
            <IconButton
              aria-label="Group info"
              title="Group info"
              onClick={() => setShowGroupInfo(true)}
            >
              <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </IconButton>
          )}
        </div>
      </header>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto p-6 space-y-4">
        {messages.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              icon={<span className="text-3xl">👋</span>}
              title={isSelfChat ? 'Your private notes' : `Say hello to ${recipientName}!`}
              description={
                isSelfChat
                  ? 'This is your personal space. Notes you write here are stored locally and never sent to anyone.'
                  : 'Messages are end-to-end encrypted. Only you and the recipient can read them.'
              }
            />
          </div>
        ) : (
          messages.map((message, index) => {
            const isSelf = message.senderId === user?.id;
            const prevMessage = index > 0 ? messages[index - 1] : null;
            const showSenderName = isGroupChat && !isSelf && (!prevMessage || prevMessage.senderId !== message.senderId);
            const senderName = message.senderName || groupMembers.find((m) => m.userId === message.senderId)?.username;

            return (
              <MessageBubble
                key={message.id}
                message={message}
                isSelf={isSelf}
                conversationId={conversationId}
                onOpenThread={(messageId) => openThread(messageId)}
                showThreadIndicator={true}
                threadReplyCount={message.threadReplyCount || 0}
                isSelected={selectedMessageId === message.id}
                onSelect={(messageId) => selectMessage(messageId)}
                senderName={senderName}
                showSenderName={showSenderName}
              />
            );
          })
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Typing indicator */}
      {peerTyping && !isSelfChat && !isGroupChat && (
        <TypingIndicator conversationId={conversationId} userName={recipientName} isTyping={true} />
      )}
      {showGroupTyping && (
        <div className="px-6 py-2 text-sm text-slate-400 animate-pulse">
          {groupTypingText}
        </div>
      )}

      {/* Input */}
      <form onSubmit={handleSend} className="border-t border-dark-700/50 p-4 bg-dark-900/30 backdrop-blur-xl">
        {/* Offline warning */}
        {!isSelfChat && !isOnline && (
          <div className="flex items-center gap-2 mb-3 px-4 py-2 rounded-xl bg-yellow-500/10 border border-yellow-500/20">
            <svg className="w-4 h-4 text-yellow-500 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
            <span className="text-xs text-yellow-400">Connecting to server... Messages will send when connected.</span>
          </div>
        )}

        {/* Emoji autocomplete dropdown */}
        <div className="relative">
          {emojiAutocomplete.isActive && (
            <EmojiAutocompleteDropdown
              suggestions={emojiAutocomplete.suggestions}
              selectedIndex={emojiAutocomplete.selectedIndex}
              onSelect={(emoji) => {
                emojiAutocomplete.selectEmoji(emoji);
                inputRef.current?.focus();
              }}
            />
          )}

          {/* Emoji picker popup */}
          {showEmojiPicker && (
            <div className="absolute bottom-full right-0 mb-2 z-50">
              <EmojiPicker
                onSelect={handleEmojiSelect}
                onClose={() => setShowEmojiPicker(false)}
              />
            </div>
          )}

          <div className="flex items-end gap-2">
            {/* File upload button */}
            <input
              ref={fileInputRef}
              type="file"
              onChange={handleFileSelect}
              className="hidden"
              accept="image/*,application/pdf,video/*,audio/*,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.zip,.rar"
            />
            <IconButton
              type="button"
              aria-label="Attach file (not end-to-end encrypted)"
              title="Attach file — files are not yet end-to-end encrypted"
              size="lg"
              onClick={() => fileInputRef.current?.click()}
              disabled={isUploading}
              className="rounded-2xl bg-dark-900/50 border border-dark-700/50"
            >
              {isUploading ? (
                <Spinner size="sm" className="text-cyan-500" />
              ) : (
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" />
                </svg>
              )}
            </IconButton>

            {/* Emoji picker button */}
            <IconButton
              type="button"
              aria-label="Emoji picker"
              aria-pressed={showEmojiPicker}
              title="Emoji picker (Ctrl+Shift+E)"
              size="lg"
              onClick={() => setShowEmojiPicker((prev) => !prev)}
              className={
                showEmojiPicker
                  ? 'rounded-2xl bg-cyan-500/20 text-cyan-400!'
                  : 'rounded-2xl bg-dark-900/50 border border-dark-700/50'
              }
            >
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M14.828 14.828a4 4 0 01-5.656 0M9 10h.01M15 10h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </IconButton>

            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              onChange={handleInputChange}
              onKeyDown={(e) => {
                emojiAutocomplete.handleKeyDown(e);
                if (e.defaultPrevented) return;
                // Enter sends; Shift+Enter inserts a newline.
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={isSelfChat ? "Write a note..." : isOnline ? "Type a message... (: for emoji)" : "Waiting for connection..."}
              className="flex-1 resize-none max-h-40 px-5 py-3 bg-dark-900/50 border border-dark-700/50 rounded-2xl text-white placeholder-slate-600 focus:outline-none focus:border-cyan-500/50 focus-visible:ring-2 focus-visible:ring-cyan-500/40 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              disabled={!isSelfChat && !isOnline}
            />

            <Button
              type="submit"
              aria-label="Send message"
              loading={isSending}
              disabled={!input.trim() || (!isSelfChat && !isOnline)}
              className="px-5 self-end"
            >
              {!isSending && (
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 12L3.269 3.126A59.768 59.768 0 0121.485 12 59.77 59.77 0 013.27 20.876L5.999 12zm0 0h7.5" />
                </svg>
              )}
            </Button>
          </div>
        </div>
      </form>

      {/* Thread Panel */}
      {parentMessage && (
        <ThreadPanel
          parentMessage={parentMessage}
          threadReplies={threadReplies}
          conversationId={conversationId}
          isOpen={!!activeThreadId}
          onClose={closeThread}
          onSendReply={handleSendThreadReply}
        />
      )}

      {/* Group Info Panel */}
      {isGroupChat && groupId && (
        <GroupInfoPanel
          groupId={groupId}
          isOpen={showGroupInfo}
          onClose={() => setShowGroupInfo(false)}
        />
      )}
    </div>
  );
}
