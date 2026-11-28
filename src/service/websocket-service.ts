import { WebSocketServer, WebSocket } from "ws";
import { createServer } from "http";
import { randomUUID } from "crypto";
import { KafkaService, KafkaMessage } from "./kafka-service";
import { ClientMessageType, ServerMessageType, MessageType } from "../enu/message-types";
import { ChatRoomManager } from "../manager/chat-room-manager";
import { ChatRoomInfo } from "../enu/events/chat-room-events";
import { KafkaTopics } from "../enu/kafka-topics";

export interface WebSocketMessage {
  type: MessageType;
  message?: string;
  targetId?: string;
  [key: string]: any;
}

export interface WebSocketServiceConfig {
  port: number;
  kafkaService: KafkaService;
}

export class WebSocketService {
  private wss: WebSocketServer;
  private readonly httpServer: any;
  private clients: Map<string, WebSocket> = new Map();
  /** PROFILE_ALIAS bound at join-chat-room — used to skip REST sender echo */
  private clientAlias: Map<string, string> = new Map();
  /** Inbox: clientId → alias (list screen, no room join) */
  private inboxAliasByClient: Map<string, string> = new Map();
  /** Inbox: alias → clientIds on this pod */
  private inboxClientsByAlias: Map<string, Set<string>> = new Map();
  private config: WebSocketServiceConfig;
  private readonly kafkaService: KafkaService;
  private readonly chatRoomManager: ChatRoomManager;

  constructor(config: WebSocketServiceConfig) {
    this.config = config;
    this.kafkaService = config.kafkaService;
    this.chatRoomManager = new ChatRoomManager();
    
    // Create HTTP server for health checks and stats
    this.httpServer = createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ 
          status: 'healthy', 
          timestamp: new Date().toISOString(),
          clients: this.clients.size,
          chatRooms: this.chatRoomManager.getChatRoomCount(),
          kafka: this.kafkaService ? 'connected' : 'disconnected'
        }));
      } else if (req.url === '/stats') {
        // Get detailed chat room statistics (optimized)
        const roomsWithStats = this.chatRoomManager.getAllChatRoomsWithStats();
        const chatRoomsStats = roomsWithStats.map(room => {
          const participants = room.participantCount > 0 
            ? Array.from(this.chatRoomManager.getChatRoomParticipants(room.chatRoomId))
            : [];
          return {
            chatRoomId: room.chatRoomId,
            participantCount: room.participantCount,
            participants: participants,
            info: room.info || null
          };
        });
        
        // Get manager stats for additional insights
        const managerStats = this.chatRoomManager.getStats();
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          timestamp: new Date().toISOString(),
          totalClients: this.clients.size,
          totalChatRooms: this.chatRoomManager.getChatRoomCount(),
          chatRooms: chatRoomsStats,
          managerStats: managerStats
        }));
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
      }
    });
    
    this.wss = new WebSocketServer({ server: this.httpServer });
    this.setupWebSocketHandlers();
    
    // Start the server
    this.httpServer.listen(config.port, () => {
      console.log(`🌐 HTTP server listening on port ${config.port}`);
    });
  }

  private setupWebSocketHandlers(): void {
    this.wss.on("connection", (ws: WebSocket, req?: any) => {
      // Generate UUID-based client ID for distributed deployments
      // TODO: Replace with profileId from Spring Boot authentication
      // When Spring Boot passes profileId via WebSocket upgrade request or initial message,
      // extract it from: req.headers, query params, or first message after connection
      // Example: const profileId = req.headers['x-profile-id'] || extractFromQuery(req.url) || awaitFirstMessage();
      // For now, use UUID to avoid conflicts in multi-pod K8s deployments
      const clientId = randomUUID();
      this.clients.set(clientId, ws);

      // Trace headers on the upgrade request (x-app-client / x-app-env / user-agent …),
      // next to the clientId so a socket session can be tied to the client that opened it.
      // Mobile RN cannot send custom WS headers (browser-style limitation) — web can.
      // Mask bearer values like the Spring AppFilter does (eyJ… prefix stays, rest truncated).
      const upgradeHeaders = req?.headers ?? {};
      const headerLog: Record<string, string> = {};
      for (const [name, value] of Object.entries(upgradeHeaders)) {
        if (typeof value !== "string" && !Array.isArray(value)) continue;
        const raw = Array.isArray(value) ? value.join(",") : value;
        headerLog[name] = name === "authorization" || name === "sec-websocket-key"
          ? `${raw.slice(0, 10)}...`
          : raw.slice(0, 64);
      }
      console.log(`✅ ${clientId} connected | url=${req?.url ?? "?"} | headers=${JSON.stringify(headerLog)}`);
      
      // Send welcome message
      this.sendToClient(ws, { type: ServerMessageType.WELCOME, clientId });
      
      // Send current client list to the new client
      this.broadcastClientList();
      
      // Notify all clients about the new connection
      this.broadcastClientConnected(clientId);

      ws.on("message", async (rawData: Buffer) => {
        try {
          const message: WebSocketMessage = JSON.parse(rawData.toString());
          await this.handleMessage(clientId, message);
        } catch (err) {
          console.error("❌ Error parsing message:", err);
          this.sendToClient(ws, { type: ServerMessageType.ERROR, message: "Invalid message format" });
        }
      });

      ws.on("close", () => {
        // Remove client from all chat rooms
        this.chatRoomManager.leaveAllChatRooms(clientId);
        this.clearInboxSubscription(clientId);
        this.clients.delete(clientId);
        this.clientAlias.delete(clientId);
        console.log(`❌ ${clientId} disconnected`);
        
        // Notify all remaining clients about the disconnection
        this.broadcastClientDisconnected(clientId);
        this.broadcastClientList();
      });

      ws.on("error", (error) => {
        console.error(`❌ WebSocket error for ${clientId}:`, error);
        this.chatRoomManager.leaveAllChatRooms(clientId);
        this.clearInboxSubscription(clientId);
        this.clients.delete(clientId);
        this.clientAlias.delete(clientId);
        this.broadcastClientDisconnected(clientId);
        this.broadcastClientList();
      });
    });
  }

  private async handleMessage(clientId: string, message: WebSocketMessage): Promise<void> {
    switch (message.type) {
      case ClientMessageType.BROADCAST_ALL:
        await this.handleBroadcast(clientId, message.message || "");
        break;

      case ClientMessageType.BROADCAST_ONE:
        this.handleDirectMessage(clientId, message.targetId || "", message.message || "");
        break;

      case ClientMessageType.KICK_ONE:
        this.handleKickClient(clientId, message.targetId || "");
        break;

      case ClientMessageType.KICK_ALL:
        this.handleKickAllClients(clientId);
        break;

      case ClientMessageType.JOIN_CHAT_ROOM:
        this.handleJoinRoom(clientId, message.chatRoomId, message.alias);
        break;

      case ClientMessageType.LEAVE_CHAT_ROOM:
        this.handleLeaveRoom(clientId, message.chatRoomId);
        break;

      case ClientMessageType.GET_CHAT_ROOMS:
        this.handleGetChatRooms(clientId);
        break;

      case ClientMessageType.SEND_CHAT_ROOM_MESSAGE:
        await this.handleSendChatRoomMessage(clientId, message.chatRoomId, message.message || message.content || "");
        break;

      case ClientMessageType.TYPING_START:
        this.handleTypingStart(clientId, message.chatRoomId);
        break;

      case ClientMessageType.TYPING_STOP:
        this.handleTypingStop(clientId, message.chatRoomId);
        break;

      case ClientMessageType.SUBSCRIBE_INBOX:
        this.handleSubscribeInbox(clientId, message.alias);
        break;

      case ClientMessageType.UNSUBSCRIBE_INBOX:
        this.handleUnsubscribeInbox(clientId);
        break;

      case ClientMessageType.OBSERVE_CHAT_ROOM:
        this.handleObserveRoom(clientId, message.chatRoomId);
        break;

      case ClientMessageType.UNOBSERVE_CHAT_ROOM:
        this.handleUnobserveRoom(clientId, message.chatRoomId);
        break;

      default:
        console.log(`❓ Unknown message type: ${message.type}`);
        const client = this.clients.get(clientId);
        if (client) {
          this.sendToClient(client, { type: ServerMessageType.ERROR, message: "Unknown command" });
        }
    }
  }

  private async handleBroadcast(from: string, message: string): Promise<void> {
    try {
      const kafkaMessage: KafkaMessage = {
        from,
        message,
        timestamp: Date.now()
      };
      
      await this.kafkaService.sendMessage(kafkaMessage);
    } catch (error) {
      console.error("Error sending broadcast to Kafka:", error);
    }
  }

  private async handleSendChatRoomMessage(from: string, chatRoomId: string | undefined, message: string): Promise<void> {
    if (!chatRoomId) {
      const client = this.clients.get(from);
      if (client) {
        this.sendToClient(client, { 
          type: ServerMessageType.ERROR, 
          message: "chatRoomId is required for sending chat room messages" 
        });
      }
      return;
    }

    if (!message || message.trim() === "") {
      const client = this.clients.get(from);
      if (client) {
        this.sendToClient(client, { 
          type: ServerMessageType.ERROR, 
          message: "Message content is required" 
        });
      }
      return;
    }

    // Check if client is in the chat room (optimized check)
    if (this.chatRoomManager.isClientObserver(from, chatRoomId) && !this.chatRoomManager.isClientInRoom(from, chatRoomId)) {
      const client = this.clients.get(from);
      if (client) {
        this.sendToClient(client, {
          type: ServerMessageType.ERROR,
          message: "Observers cannot send messages"
        });
      }
      return;
    }
    if (!this.chatRoomManager.isClientInRoom(from, chatRoomId)) {
      const client = this.clients.get(from);
      if (client) {
        this.sendToClient(client, {
          type: ServerMessageType.ERROR,
          message: `You must join chat room ${chatRoomId} before sending messages`
        });
      }
      return;
    }

    try {
      // Send message to Kafka with chatRoomId
      // The ChatMessageConsumer will pick it up and broadcast to all participants in the room
      const kafkaMessage: KafkaMessage & { chatRoomId: string; content?: string } = {
        from,
        message,
        content: message, // Include both for compatibility
        chatRoomId: chatRoomId,
        timestamp: Date.now()
      };
      
      await this.kafkaService.sendMessage(kafkaMessage, KafkaTopics.WS_CHAT_MESSAGES);
      
      console.log(`📤 [WebSocketService] Client ${from} sent message to chat room ${chatRoomId} via Kafka`);
    } catch (error) {
      console.error("Error sending chat room message to Kafka:", error);
      const client = this.clients.get(from);
      if (client) {
        this.sendToClient(client, { 
          type: ServerMessageType.ERROR, 
          message: "Failed to send message to chat room" 
        });
      }
    }
  }

  private handleDirectMessage(from: string, targetId: string, message: string): void {
    const targetClient = this.clients.get(targetId);
    if (targetClient && targetClient.readyState === WebSocket.OPEN) {
      this.sendToClient(targetClient, {
        type: ServerMessageType.DIRECT,
        from,
        message,
        timestamp: Date.now()
      });
      console.log(`📤 Direct: ${from} → ${targetId}: ${message}`);
    } else {
      console.log(`❌ Target client ${targetId} not found or not connected`);
    }
  }

  private handleKickClient(from: string, targetId: string): void {
    const targetClient = this.clients.get(targetId);
    if (targetClient) {
      this.sendToClient(targetClient, { 
        type: ServerMessageType.KICKED, 
        message: "You have been kicked out." 
      });
      targetClient.close();
      this.clients.delete(targetId);
      console.log(`👢 ${from} kicked ${targetId}`);
      this.broadcastClientList();
    }
  }

  private handleKickAllClients(from: string): void {
    console.log(`👢 ${from} kicked all clients`);
    for (const [clientId, client] of this.clients) {
      if (clientId !== from) {
        this.sendToClient(client, { 
          type: ServerMessageType.KICKED, 
          message: "All clients disconnected." 
        });
        client.close();
      }
    }
    this.clients.clear();
  }

  private sendToClient(client: WebSocket, message: any): void {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(message));
    }
  }

  private broadcastToAll(message: any): void {
    for (const [, client] of this.clients) {
      this.sendToClient(client, message);
    }
  }

  /**
   * Handle join chat room request from client
   */
  private static canonAlias(alias: string | undefined): string {
    if (!alias) {
      return "";
    }
    return alias.trim().replace(/^@/, "").toLowerCase();
  }

  private handleJoinRoom(clientId: string, chatRoomId: string | undefined, alias?: string): void {
    if (!chatRoomId) {
      const client = this.clients.get(clientId);
      if (client) {
        this.sendToClient(client, { 
          type: ServerMessageType.ERROR, 
          message: "chatRoomId is required" 
        });
      }
      return;
    }

    const wasAlreadyInRoom = this.chatRoomManager.isClientInRoom(clientId, chatRoomId);
    const bound = WebSocketService.canonAlias(alias);
    if (bound) {
      this.clientAlias.set(clientId, bound);
    }
    const success = this.chatRoomManager.joinChatRoom(clientId, chatRoomId);
    const client = this.clients.get(clientId);
    
    if (client && success) {
      // Get all participants after join
      const participants = Array.from(this.chatRoomManager.getChatRoomParticipants(chatRoomId));
      
      // Send confirmation to the joining client
      this.sendToClient(client, {
        type: ServerMessageType.CHAT_ROOM_JOINED,
        chatRoomId: chatRoomId,
        message: `Successfully joined chat room ${chatRoomId}`
      });

      // Send current online participants to the joining client
      this.sendToClient(client, {
        type: ServerMessageType.CHAT_ROOM_PARTICIPANTS_ONLINE,
        chatRoomId: chatRoomId,
        participants: participants
      });

      // If this is a new join (not already in room), notify existing participants in real-time
      if (!wasAlreadyInRoom) {
        // Broadcast to all other participants in the room (excluding the new joiner)
        const otherParticipants = participants.filter(p => p !== clientId);
        if (otherParticipants.length > 0) {
          // Notify existing participants that someone new joined
          this.broadcastToChatRoom(chatRoomId, {
            type: ServerMessageType.CHAT_ROOM_PARTICIPANT_JOINED,
            chatRoomId: chatRoomId,
            participantId: clientId,
            participants: participants // Send updated full list
          }, clientId); // Exclude the new joiner from this broadcast
        }
      }

      console.log(`✅ [WebSocketService] Client ${clientId} joined chat room ${chatRoomId}`);
    }
  }

  /**
   * Handle leave chat room request from client
   */
  private handleLeaveRoom(clientId: string, chatRoomId: string | undefined): void {
    if (!chatRoomId) {
      const client = this.clients.get(clientId);
      if (client) {
        this.sendToClient(client, { 
          type: ServerMessageType.ERROR, 
          message: "chatRoomId is required" 
        });
      }
      return;
    }

    // Get participants before leaving (to notify them)
    const participantsBeforeLeave = Array.from(this.chatRoomManager.getChatRoomParticipants(chatRoomId));
    const wasInRoom = participantsBeforeLeave.includes(clientId);

    this.chatRoomManager.leaveChatRoom(clientId, chatRoomId);
    const client = this.clients.get(clientId);
    
    if (client) {
      this.sendToClient(client, {
        type: ServerMessageType.CHAT_ROOM_LEFT,
        chatRoomId: chatRoomId,
        message: `Left chat room ${chatRoomId}`
      });
    }

    // If client was actually in the room, notify remaining participants in real-time
    if (wasInRoom) {
      const remainingParticipants = Array.from(this.chatRoomManager.getChatRoomParticipants(chatRoomId));
      
      // Notify remaining participants that someone left
      if (remainingParticipants.length > 0) {
        this.broadcastToChatRoom(chatRoomId, {
          type: ServerMessageType.CHAT_ROOM_PARTICIPANT_LEFT,
          chatRoomId: chatRoomId,
          participantId: clientId,
          participants: remainingParticipants // Send updated list without the leaver
        });
      }
    }

      console.log(`👋 [WebSocketService] Client ${clientId} left chat room ${chatRoomId}`);
  }

  private handleObserveRoom(clientId: string, chatRoomId: string | undefined): void {
    if (!chatRoomId) {
      const client = this.clients.get(clientId);
      if (client) {
        this.sendToClient(client, { type: ServerMessageType.ERROR, message: "chatRoomId is required" });
      }
      return;
    }
    this.chatRoomManager.observeChatRoom(clientId, chatRoomId);
    const client = this.clients.get(clientId);
    if (client) {
      this.sendToClient(client, {
        type: ServerMessageType.CHAT_ROOM_OBSERVED,
        chatRoomId,
        message: `Observing chat room ${chatRoomId}`
      });
    }
  }

  private handleUnobserveRoom(clientId: string, chatRoomId: string | undefined): void {
    if (!chatRoomId) {
      return;
    }
    this.chatRoomManager.unobserveChatRoom(clientId, chatRoomId);
    const client = this.clients.get(clientId);
    if (client) {
      this.sendToClient(client, {
        type: ServerMessageType.CHAT_ROOM_UNOBSERVED,
        chatRoomId
      });
    }
  }

  kickAliasFromRoom(chatRoomId: string, aliasRaw?: string): void {
    const alias = WebSocketService.canonAlias(aliasRaw);
    if (!chatRoomId || !alias) {
      console.warn(`⚠️ [WebSocketService] kickAliasFromRoom missing chatRoomId or alias`);
      return;
    }
    const event = {
      type: ServerMessageType.CHAT_ROOM_KICKED,
      chatRoomId,
      alias,
    };
    const participants = Array.from(this.chatRoomManager.getChatRoomParticipants(chatRoomId));
    const kickedIds = participants.filter((id) => this.clientAlias.get(id) === alias);

    for (const clientId of kickedIds) {
      const client = this.clients.get(clientId);
      if (client) {
        this.sendToClient(client, event);
      }
    }
    this.broadcastToChatRoom(chatRoomId, event, undefined, alias);

    if (kickedIds.length === 0) {
      console.log(`👢 [WebSocketService] kick alias=${alias} room=${chatRoomId} sockets=0 (event broadcast, no leave)`);
      return;
    }
    setTimeout(() => {
      for (const clientId of kickedIds) {
        this.handleLeaveRoom(clientId, chatRoomId);
      }
    }, 300);
    console.log(`👢 [WebSocketService] kick alias=${alias} room=${chatRoomId} sockets=${kickedIds.length} leave in 300ms`);
  }

  /**
   * Handle typing start indicator from client
   */
  private handleTypingStart(clientId: string, chatRoomId: string | undefined): void {
    if (!chatRoomId) {
      const client = this.clients.get(clientId);
      if (client) {
        this.sendToClient(client, { 
          type: ServerMessageType.ERROR, 
          message: "chatRoomId is required for typing indicator" 
        });
      }
      return;
    }

    // Check if client is in the chat room
    if (!this.chatRoomManager.isClientInRoom(clientId, chatRoomId)) {
      const client = this.clients.get(clientId);
      if (client) {
        this.sendToClient(client, { 
          type: ServerMessageType.ERROR, 
          message: `You must join chat room ${chatRoomId} before sending typing indicators` 
        });
      }
      return;
    }

    // Fan-out via Kafka so every CMF pod can deliver to local sockets in this room.
    this.kafkaService.sendJson(KafkaTopics.WS_TYPING, {
      chatRoomId,
      originClientId: clientId,
      participantId: clientId,
      isTyping: true,
    }).catch((err) => console.error("❌ typing-start kafka:", err));
  }

  /**
   * Handle typing stop indicator from client
   */
  private handleTypingStop(clientId: string, chatRoomId: string | undefined): void {
    if (!chatRoomId) {
      return; // Silently ignore if no chatRoomId
    }

    // Check if client is in the chat room
    if (!this.chatRoomManager.isClientInRoom(clientId, chatRoomId)) {
      return; // Silently ignore if not in room
    }

    this.kafkaService.sendJson(KafkaTopics.WS_TYPING, {
      chatRoomId,
      originClientId: clientId,
      participantId: clientId,
      isTyping: false,
    }).catch((err) => console.error("❌ typing-stop kafka:", err));
  }

  /**
   * Handle get chat rooms request from client
   * Optimized to use getAllChatRoomsWithStats for better performance
   */
  private handleGetChatRooms(clientId: string): void {
    // Use optimized method that returns stats in one call
    const roomsWithStats = this.chatRoomManager.getAllChatRoomsWithStats();
    const chatRoomsInfo = roomsWithStats.map(room => {
      const participants = Array.from(this.chatRoomManager.getChatRoomParticipants(room.chatRoomId));
      return {
        chatRoomId: room.chatRoomId,
        name: room.info?.name,
        type: room.info?.type,
        participantCount: room.participantCount,
        participants: participants,
        createdAt: room.info?.createdAt,
        participantIds: room.info?.participantIds
      };
    });

    const client = this.clients.get(clientId);
    if (client) {
      this.sendToClient(client, {
        type: ServerMessageType.CHAT_ROOM_LIST,
        totalCount: roomsWithStats.length,
        chatRooms: chatRoomsInfo
      });
      console.log(`📋 [WebSocketService] Sent chat room list to client ${clientId}: ${roomsWithStats.length} rooms`);
    }
  }

  /**
   * Create a chat room (called when Spring Boot creates a chat room via Kafka)
   */
  createChatRoom(chatRoomId: string, info?: Partial<ChatRoomInfo>): void {
    this.chatRoomManager.createChatRoom(chatRoomId, info);
    
    // Notify all clients that a new chat room was created
    this.broadcastToAll({
      type: ServerMessageType.CHAT_ROOM_CREATED,
      chatRoomId: chatRoomId,
      ...info
    });
    
    console.log(`🏠 [WebSocketService] Chat room created: chat_room_${chatRoomId}`);
  }

  /**
   * Broadcast chat room message to a specific chat room (not all clients)
   * @param chatRoomId - The chat room ID to broadcast to
   * @param message - The message to broadcast
   * @param excludeClientId - Optional client ID to exclude from the broadcast
   */
  broadcastToChatRoom(chatRoomId: string, message: any, excludeClientId?: string, excludeAliasRaw?: string): void {
    const participants = this.chatRoomManager.getChatRoomParticipants(chatRoomId);
    const observers = this.chatRoomManager.getChatRoomObservers(chatRoomId);
    const recipients = new Set<string>([...participants, ...observers]);
    let sentCount = 0;
    const excludeAlias = WebSocketService.canonAlias(excludeAliasRaw);

    console.log(`📡 [WebSocketService] Broadcasting to chat room ${chatRoomId}`);
    console.log(`   Total participants in room: ${participants.size}`);
    console.log(`   Connected clients: ${this.clients.size}`);
    if (excludeClientId) {
      console.log(`   Excluding client: ${excludeClientId}`);
    }
    if (excludeAlias) {
      console.log(`   Excluding alias: ${excludeAlias}`);
    }

    for (const clientId of recipients) {
      if (excludeClientId && clientId === excludeClientId) {
        continue;
      }
      if (excludeAlias && this.clientAlias.get(clientId) === excludeAlias) {
        continue;
      }

      const client = this.clients.get(clientId);
      if (client) {
        this.sendToClient(client, message);
        sentCount++;
        console.log(`   ✅ Sent to client: ${clientId}`);
      } else {
        console.log(`   ⚠️ Client ${clientId} not found in connected clients`);
      }
    }

    if (sentCount === 0) {
      console.log(`⚠️ [WebSocketService] No participants received message in chat room ${chatRoomId}`);
      console.log(`   Participants in room: ${Array.from(participants).join(', ') || 'none'}`);
    } else {
      console.log(`✅ [WebSocketService] Broadcasted to chat room ${chatRoomId}: ${sentCount}/${participants.size - (excludeClientId ? 1 : 0)} participants received`);
    }
  }

  /**
   * Broadcast chat room message to a specific chat room
   * Falls back to broadcasting to all if chatRoomId is not provided
   * @param message - The message to broadcast
   * @param excludeClientId - Optional client ID to exclude from receiving the message (e.g., the sender)
   */
  broadcastChatMessage(message: any, excludeClientId?: string, excludeAlias?: string): void {
    const chatRoomId = message.chatRoomId;
    
    if (chatRoomId) {
      this.broadcastToChatRoom(chatRoomId, {
        type: ServerMessageType.CHAT_ROOM_MESSAGE_RECEIVED,
        ...message
      }, excludeClientId, excludeAlias);
    } else {
      // Fallback: broadcast to all (backward compatibility)
      // If excludeClientId is provided, skip that client
      if (excludeClientId) {
        for (const [clientId, client] of this.clients) {
          if (clientId !== excludeClientId) {
            this.sendToClient(client, {
              type: ServerMessageType.CHAT_ROOM_MESSAGE_RECEIVED,
              ...message
            });
          }
        }
        console.log(`📤 [WebSocketService] Broadcasted chat room message to all ${this.clients.size - 1} clients (excluded sender: ${excludeClientId})`);
      } else {
        this.broadcastToAll({
          type: ServerMessageType.CHAT_ROOM_MESSAGE_RECEIVED,
          ...message
        });
        console.log(`📤 [WebSocketService] Broadcasted chat room message to all ${this.clients.size} clients (no chatRoomId)`);
      }
    }
  }

  /**
   * Get chat room manager instance (for consumers to use)
   */
  getChatRoomManager(): ChatRoomManager {
    return this.chatRoomManager;
  }

  private handleSubscribeInbox(clientId: string, alias?: string): void {
    const bound = WebSocketService.canonAlias(alias);
    const client = this.clients.get(clientId);
    if (!bound) {
      if (client) {
        this.sendToClient(client, { type: ServerMessageType.ERROR, message: "alias is required for subscribe-inbox" });
      }
      return;
    }
    this.clearInboxSubscription(clientId);
    this.inboxAliasByClient.set(clientId, bound);
    let set = this.inboxClientsByAlias.get(bound);
    if (!set) {
      set = new Set();
      this.inboxClientsByAlias.set(bound, set);
    }
    set.add(clientId);
    if (client) {
      this.sendToClient(client, { type: ServerMessageType.INBOX_SUBSCRIBED, alias: bound });
    }
    console.log(`📬 [WebSocketService] inbox subscribed client=${clientId} alias=${bound}`);
  }

  private handleUnsubscribeInbox(clientId: string): void {
    this.clearInboxSubscription(clientId);
    const client = this.clients.get(clientId);
    if (client) {
      this.sendToClient(client, { type: ServerMessageType.INBOX_UNSUBSCRIBED });
    }
  }

  private clearInboxSubscription(clientId: string): void {
    const alias = this.inboxAliasByClient.get(clientId);
    if (!alias) {
      return;
    }
    this.inboxAliasByClient.delete(clientId);
    const set = this.inboxClientsByAlias.get(alias);
    if (set) {
      set.delete(clientId);
      if (set.size === 0) {
        this.inboxClientsByAlias.delete(alias);
      }
    }
  }

  /**
   * Fan-out to sockets that subscribed inbox as one of participantAliases (this pod only).
   */
  deliverInboxMessage(payload: {
    chatRoomId: string;
    messageId?: string;
    nonce?: string;
    from?: string;
    content?: string;
    attachments?: unknown[];
    sentTimestamp?: number;
    participantAliases?: string[];
  }): void {
    const sender = WebSocketService.canonAlias(payload.from);
    const aliases = payload.participantAliases || [];
    if (aliases.length === 0) {
      return;
    }
    const seen = new Set<string>();
    for (const raw of aliases) {
      const alias = WebSocketService.canonAlias(raw);
      if (!alias) {
        continue;
      }
      if (sender && alias === sender) {
        continue;
      }
      const clientIds = this.inboxClientsByAlias.get(alias);
      if (!clientIds) {
        continue;
      }
      for (const clientId of clientIds) {
        if (seen.has(clientId)) {
          continue;
        }
        seen.add(clientId);
        const client = this.clients.get(clientId);
        if (!client) {
          continue;
        }
        this.sendToClient(client, {
          type: ServerMessageType.INBOX_MESSAGE,
          chatRoomId: payload.chatRoomId,
          messageId: payload.messageId,
          nonce: payload.nonce,
          from: payload.from,
          content: payload.content ?? "",
          attachments: payload.attachments || [],
          sentTimestamp: payload.sentTimestamp,
        });
      }
    }
  }

  private broadcastClientList(): void {
    const clientList = Array.from(this.clients.keys());
    this.broadcastToAll({ type: ServerMessageType.CLIENT_LIST, clients: clientList });
  }

  private broadcastClientConnected(clientId: string): void {
    this.broadcastToAll({ type: ServerMessageType.CLIENT_CONNECTED, clientId });
  }

  private broadcastClientDisconnected(clientId: string): void {
    this.broadcastToAll({ type: ServerMessageType.CLIENT_DISCONNECTED, clientId });
  }


  getClientCount(): number {
    return this.clients.size;
  }

  close(): void {
    // Close all WebSocket connections
    for (const [, client] of this.clients) {
      client.close();
    }
    this.clients.clear();
    
    // Close WebSocket server
    this.wss.close();
    
    // Close HTTP server
    if (this.httpServer) {
      this.httpServer.close();
    }
    
    console.log("✅ WebSocket and HTTP servers closed");
  }

}
