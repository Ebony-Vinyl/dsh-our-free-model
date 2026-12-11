"""OFM-owned offline GPU worker. SOURCE/UNVERIFIED; run only in reviewed packs.
No installer, model download, remote-code loading, shell or telemetry. The host
supplies a reviewed uv environment, pinned source tree and local model directory.
"""
import argparse
import hmac
import io
import json
import os
from pathlib import Path
import struct
import sys
import threading
import wave
from http.server import BaseHTTPRequestHandler, HTTPServer


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--engine', choices=['cosyvoice3', 'qwen3-tts', 'chatterbox'], required=True)
    parser.add_argument('--code-root', type=Path, required=True)
    parser.add_argument('--model-root', type=Path, required=True)
    parser.add_argument('--auth-file', type=Path, required=True)
    parser.add_argument('--port', type=int, required=True)
    args = parser.parse_args()
    for key in ['HF_HUB_OFFLINE', 'HF_HUB_DISABLE_TELEMETRY', 'TRANSFORMERS_OFFLINE', 'DO_NOT_TRACK']:
        os.environ[key] = '1'
    auth_file = args.auth_file.resolve(strict=True)
    cwd = auth_file.parent
    if auth_file.is_symlink() or not 1024 <= args.port <= 65535:
        raise ValueError('invalid private session')
    auth = auth_file.read_text(encoding='ascii')
    if len(auth) != 64:
        raise ValueError('invalid private session')
    sys.path.insert(0, str(args.code_root.resolve(strict=True)))
    model_root = str(args.model_root.resolve(strict=True))
    lock = threading.Lock()
    model = None

    def load():
        nonlocal model
        if model is not None:
            return
        if args.engine == 'cosyvoice3':
            from cosyvoice.cli.cosyvoice import AutoModel
            model = AutoModel(model_dir=model_root, load_jit=False, load_trt=False, fp16=True)
        elif args.engine == 'qwen3-tts':
            import torch
            from qwen_tts import Qwen3TTSModel
            model = Qwen3TTSModel.from_pretrained(model_root, device_map='cuda:0', dtype=torch.float16,
                                                attn_implementation='sdpa', local_files_only=True)
        else:
            from chatterbox.mtl_tts import ChatterboxMultilingualTTS
            # Pack uses the explicit local loader; never call from_pretrained()
            # which can fetch a remote repository on some upstream revisions.
            model = ChatterboxMultilingualTTS.from_local(model_root, device='cuda')

    def synthesize(body):
        if set(body) != {'text', 'reference', 'transcript', 'language', 'parameters'}:
            raise ValueError('invalid request')
        value = body['text']
        if not isinstance(value, str) or not 1 <= len(value) <= 300:
            raise ValueError('invalid text')
        ref_name = body['reference']
        if not isinstance(ref_name, str) or '/' in ref_name or '\\' in ref_name or ':' in ref_name or not ref_name.endswith('.wav'):
            raise ValueError('invalid reference')
        reference = (cwd / ref_name).resolve(strict=True)
        if reference.parent != cwd or reference.is_symlink() or reference.stat().st_size > 6 * 1024 * 1024:
            raise ValueError('invalid reference')
        transcript = body['transcript']
        if not isinstance(transcript, str) or not 1 <= len(transcript) <= 4000:
            raise ValueError('invalid transcript')
        language = body['language']
        if language not in ['en-US', 'zh-CN']:
            raise ValueError('unsupported language')
        parameters = body['parameters']
        if not isinstance(parameters, dict):
            raise ValueError('invalid controls')
        load()
        if args.engine == 'cosyvoice3':
            import torch
            if set(parameters) - {'instruct', 'speed', 'seed'}:
                raise ValueError('unsupported controls')
            if parameters.get('speed', 1) != 1:
                raise ValueError('unsupported speed')
            if 'seed' in parameters:
                torch.manual_seed(int(parameters['seed']))
            if 'instruct' in parameters:
                outputs = list(model.inference_instruct2(value, parameters['instruct'], str(reference), stream=False))
            else:
                outputs = list(model.inference_zero_shot(value, transcript, str(reference), stream=False))
            samples = torch.cat([row['tts_speech'].flatten() for row in outputs]).detach().float().cpu().numpy()
            sample_rate = model.sample_rate
        elif args.engine == 'qwen3-tts':
            if set(parameters) - {'x_vector_only_mode', 'temperature', 'top_p', 'seed'}:
                raise ValueError('unsupported controls')
            if set(parameters) - {'x_vector_only_mode', 'seed'}:
                raise ValueError('controls await model-specific verification')
            if 'seed' in parameters:
                import torch
                torch.manual_seed(int(parameters['seed']))
            samples_list, sample_rate = model.generate_voice_clone(text=value,
                language='Chinese' if language == 'zh-CN' else 'English', ref_audio=str(reference),
                ref_text=transcript, x_vector_only_mode=bool(parameters.get('x_vector_only_mode', False)))
            samples = samples_list[0]
        else:
            if set(parameters) - {'exaggeration', 'cfg_weight', 'temperature'}:
                raise ValueError('unsupported controls')
            output = model.generate(value, language_id='zh' if language == 'zh-CN' else 'en',
                audio_prompt_path=str(reference), **parameters)
            samples = output.detach().float().cpu().numpy().reshape(-1)
            sample_rate = model.sr
        if not 8000 <= sample_rate <= 96000 or len(samples) > sample_rate * 120:
            raise ValueError('invalid waveform')
        pcm = bytearray()
        for sample in samples:
            sample = float(sample)
            if not -100 < sample < 100:
                raise ValueError('invalid waveform')
            pcm.extend(struct.pack('<h', max(-32768, min(32767, round(sample * 32768)))))
        out = io.BytesIO()
        with wave.open(out, 'wb') as writer:
            writer.setnchannels(1)
            writer.setsampwidth(2)
            writer.setframerate(sample_rate)
            writer.writeframes(pcm)
        return out.getvalue()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *unused):
            pass

        def authenticated(self):
            return hmac.compare_digest(self.headers.get('Authorization', ''), 'Bearer ' + auth)

        def reply(self, status, payload, mime='application/json'):
            self.send_response(status)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(payload)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self):
            if not self.authenticated():
                return self.reply(401, b'{"error":"unauthorized"}')
            if self.path != '/health':
                return self.reply(404, b'{"error":"not_found"}')
            # Readiness is model load + health, never inference proof.
            try:
                load()
                self.reply(200, json.dumps({'engine': args.engine, 'state': 'ready', 'inferenceTested': False}).encode())
            except Exception:
                self.reply(503, b'{"error":"not_ready"}')

        def do_POST(self):
            if not self.authenticated():
                return self.reply(401, b'{"error":"unauthorized"}')
            if self.path != '/synthesize':
                return self.reply(404, b'{"error":"not_found"}')
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 32768 or self.headers.get('Transfer-Encoding'):
                    raise ValueError('invalid length')
                body = json.loads(self.rfile.read(length))
                with lock:
                    payload = synthesize(body)
                self.reply(200, payload, 'audio/wav')
            except Exception:
                self.reply(422, b'{"error":"synthesis_failed"}')

    HTTPServer(('127.0.0.1', args.port), Handler).serve_forever(poll_interval=0.2)


if __name__ == '__main__':
    main()



