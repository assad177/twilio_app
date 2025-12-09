// src/twilio/twilio.service.ts
import { Injectable, OnModuleInit } from '@nestjs/common';
import { WebSocketServer } from 'ws';
import { Server } from 'http';
import WebSocket from 'ws';
import { decode as mulawDecode, encode as mulawEncode } from 'mulaw-js';
import { spawn } from 'child_process';

interface QueuedAudio {
  type: 'input_audio_buffer.append';
  audio: string;
}

interface TwilioWebSocket extends WebSocket {
  streamSid?: string;
  pingInterval?: NodeJS.Timeout;
  cleanupDone?: boolean;
}

@Injectable()
export class TwilioService implements OnModuleInit {
  private wss: WebSocketServer;
  private elevenConnections = new Map<TwilioWebSocket, WebSocket>();
  private queues = new Map<TwilioWebSocket, QueuedAudio[]>();
  private elevenReady = new Map<TwilioWebSocket, boolean>();

  private apiKey = 'sk_084d3b8180a91bb56ba4410bfd4c843310f46e7327d0d2e2';
  private agentId = 'agent_7201kbbzrwrnetv86dxckseqangd';

  onModuleInit() {
    console.log('🚀 Twilio Service initialized');
  }

  initServer(server: Server) {
    console.log('🔌 Initializing Twilio WebSocket server');

    this.wss = new WebSocketServer({ noServer: true });

    this.wss.on('connection', (ws: TwilioWebSocket) => {
      console.log('📞 Twilio connected');

      const eleven = new WebSocket(
        `wss://api.elevenlabs.io/v1/convai/conversation?agent_id=${this.agentId}`,
        { headers: { 'xi-api-key': this.apiKey }, perMessageDeflate: false }
      );

      this.elevenConnections.set(ws, eleven);
      this.queues.set(ws, []);
      this.elevenReady.set(ws, false);
      ws.cleanupDone = false;

      // ELEVENLABS EVENTS
      eleven.on('open', () => {
        console.log('✅ ElevenLabs WebSocket opened');
        eleven.send(JSON.stringify({
          type: 'conversation_start',
          audio_format: { sample_rate: 16000, channels: 1 }
        }));
      });

      eleven.on('message', (data: Buffer) => {
        try {
          const msg = JSON.parse(data.toString());

          if (msg.type === 'conversation_initiation_metadata') {
            this.elevenReady.set(ws, true);
            const queue = this.queues.get(ws) || [];
            for (const audio of queue) eleven.send(JSON.stringify(audio));
            this.queues.set(ws, []);
          } else if (msg.type === 'audio' && ws.streamSid) {
            const pcm = Buffer.from(msg.audio_event?.audio_base_64 || '', 'base64');
            const mulawAudio = mulawEncode(pcm);
            ws.send(JSON.stringify({
              event: 'media',
              streamSid: ws.streamSid,
              media: { payload: Buffer.from(mulawAudio).toString('base64') }
            }));
          } else if (msg.type === 'ping') {
            eleven.send(JSON.stringify({ type: 'pong', event_id: msg.ping_event?.event_id }));
          }
        } catch (err) {
          console.error('❌ ElevenLabs parse error:', err);
        }
      });

      // TWILIO EVENTS
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          const eleven = this.elevenConnections.get(ws);
          if (!eleven) return;

          switch (msg.event) {
            case 'start':
              ws.streamSid = msg.start?.streamSid;
              console.log('🎤 Twilio stream started:', ws.streamSid);
              break;

            case 'media':
              if (!msg.media?.payload) return;

              const mulaw = Buffer.from(msg.media.payload, 'base64');
              const pcm8k = Buffer.from(mulawDecode(mulaw)); // Buffer ensure

              // FFmpeg resampling 8k -> 16k
              const ffmpeg = spawn('ffmpeg', [
                '-f', 's16le', '-ar', '8000', '-ac', '1',
                '-i', 'pipe:0',
                '-ar', '16000', '-ac', '1',
                '-f', 's16le', 'pipe:1'
              ]);

              const chunks: Buffer[] = [];
              ffmpeg.stdout.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
              ffmpeg.stderr.on('data', (data) => console.log('FFmpeg:', data.toString()));
              ffmpeg.on('error', (err) => console.error('FFmpeg error:', err));

              ffmpeg.stdin.write(pcm8k);
              ffmpeg.stdin.end();

              ffmpeg.on('close', () => {
                const pcm16 = Buffer.concat(chunks);
                const audioChunk: QueuedAudio = {
                  type: 'input_audio_buffer.append',
                  audio: pcm16.toString('base64')
                };

                if (this.elevenReady.get(ws)) eleven.send(JSON.stringify(audioChunk));
                else {
                  const q = this.queues.get(ws) || [];
                  if (q.length < 100) q.push(audioChunk);
                  this.queues.set(ws, q);
                }
              });
              break;

            case 'stop':
              if (eleven.readyState === WebSocket.OPEN) {
                eleven.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
                eleven.send(JSON.stringify({ type: 'response.create' }));
              }
              break;
          }
        } catch (err) {
          console.error('❌ Twilio parse error:', err);
        }
      });

      // CLEANUP
      ws.on('close', () => this.cleanup(ws));
      ws.on('error', (err) => console.error('❌ Twilio WS error:', err.message));

      ws.pingInterval = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.ping();
        if (eleven.readyState === WebSocket.OPEN) eleven.send(JSON.stringify({ type: 'ping' }));
      }, 30000);
    });

    server.on('upgrade', (req, socket, head) => {
      if (req.url === '/voice') {
        this.wss.handleUpgrade(req, socket, head, (ws) =>
          this.wss.emit('connection', ws as TwilioWebSocket, req)
        );
      } else socket.destroy();
    });

    console.log('🔉 WebSocket listening on /voice');
  }

  private cleanup(ws: TwilioWebSocket) {
    if (ws.cleanupDone) return;
    ws.cleanupDone = true;

    if (ws.pingInterval) clearInterval(ws.pingInterval);

    const eleven = this.elevenConnections.get(ws);
    if (eleven && eleven.readyState === WebSocket.OPEN) eleven.close(1000, 'Twilio disconnected');

    this.elevenConnections.delete(ws);
    this.queues.delete(ws);
    this.elevenReady.delete(ws);
  }
}
