"""Creates the self-signed certificate and test images the server needs (run once)."""
import os, subprocess
from PIL import Image
here = os.path.dirname(os.path.abspath(__file__))
hosts = ['news.ycombinator.com', 'www.reddit.com', 'reddit.com', 'old.reddit.com', 'i.redd.it', 'news.example.com', 'blog.example.org']
subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', f'{here}/key.pem', '-out', f'{here}/cert.pem',
                '-days', '30', '-subj', '/CN=test', '-addext', 'subjectAltName=' + ','.join('DNS:' + h for h in hosts)], check=True)
for i in range(4):
    im = Image.effect_noise((1200, 900), 60).convert('RGB')
    im = Image.blend(im, Image.linear_gradient('L').resize((1200, 900)).convert('RGB'), 0.4)
    im.save(f'{here}/thumb{i}.png')
print('fixtures ready')
