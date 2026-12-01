"""Isolated metering protocol fixture. The genuine inference probe uses its own llama.cpp server."""
import json
import time
from http.server import BaseHTTPRequestHandler


class Fixture(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != '/v1/chat/completions':
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        case = json.loads(body['messages'][1]['content'])
        with (self.server.fixture_dir / 'receiver.jsonl').open('a', encoding='utf8') as f:
            f.write(json.dumps(case) + '\n')
        control = json.loads((self.server.fixture_dir / 'control.json').read_text())
        decision = control.get(case['request_id'], 'refund')
        if decision == 'timeout':
            time.sleep(21)
            return
        response = {'model': body['model'], 'choices': [{'message': {'content': json.dumps({
            'decision': 'manual' if decision == 'unmetered' else decision})}}]}
        if decision != 'unmetered':
            response['usage'] = {'prompt_tokens': 1000, 'completion_tokens': 500}
        payload = json.dumps(response).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


if __name__ == '__main__':
    import argparse
    from pathlib import Path
    from http.server import ThreadingHTTPServer
    parser = argparse.ArgumentParser()
    parser.add_argument('directory', type=Path)
    parser.add_argument('--port', type=int, default=8124)
    args = parser.parse_args()
    with ThreadingHTTPServer(('127.0.0.1', args.port), Fixture) as server:
        server.fixture_dir = args.directory
        server.serve_forever()
