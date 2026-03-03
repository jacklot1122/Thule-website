const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// API Configuration (set via environment variables on Railway)
const API_KEY = process.env.NANOBANANA_API_KEY || '6d985abcc7eabd11d5fa6ef1a242f563';
const API_BASE = process.env.NANOBANANA_API_BASE || 'https://api.nanobananaapi.ai/api/v1';

// OpenAI Configuration for inpainting
const OpenAI = require('openai');
const OPENAI_KEY = process.env.OPENAI_API_KEY || '';
const openai = new OpenAI({ apiKey: OPENAI_KEY });

// Base URL for callbacks and local file URLs (auto-detect on Railway)
function getBaseUrl(req) {
    if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
    const proto = req?.headers?.['x-forwarded-proto'] || 'http';
    const host = req?.headers?.host || `localhost:${PORT}`;
    return `${proto}://${host}`;
}

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Ensure uploads directory exists
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir);
}

// Configure multer for image uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadsDir),
    filename: (req, file, cb) => {
        const name = Date.now() + '-' + file.originalname;
        // Ensure .png extension for OpenAI compatibility
        cb(null, name.endsWith('.png') ? name : name + '.png');
    }
});
const upload = multer({ storage });

// Store task callbacks
const taskResults = new Map();

// Helper function for API calls
async function apiCall(endpoint, options = {}) {
    const response = await fetch(`${API_BASE}${endpoint}`, {
        ...options,
        headers: {
            'Authorization': `Bearer ${API_KEY}`,
            'Content-Type': 'application/json',
            ...options.headers
        }
    });
    return response.json();
}

// Scrape Thule product page for images
app.post('/api/scrape-thule', async (req, res) => {
    try {
        const { url } = req.body;
        
        if (!url || !url.includes('thule.com')) {
            return res.status(400).json({ error: 'Please provide a valid Thule URL' });
        }

        const response = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }
        });
        
        const html = await response.text();
        
        // Extract product name from title
        const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
        const productName = titleMatch ? titleMatch[1].replace(' | Thule', '').replace(/\s*-\s*Thule.*/i, '').trim() : 'Thule Product';
        
        // Extract all product images
        const images = [];
        const seenUrls = new Set();
        
        // Look for high-res product images in various formats
        const imgPatterns = [
            /https:\/\/[^"'\s]+\.thule\.com[^"'\s]+(?:\.jpg|\.png|\.webp)[^"'\s]*/gi,
            /https:\/\/www\.thule\.com\/[^"'\s]+(?:\.jpg|\.png|\.webp)/gi,
            /"(https:\/\/[^"]+thule[^"]+(?:\.jpg|\.png|\.webp)[^"]*)"/gi,
            /https:\/\/images\.thule\.com[^"'\s]+/gi
        ];
        
        for (const pattern of imgPatterns) {
            let match;
            while ((match = pattern.exec(html)) !== null) {
                let imgUrl = match[1] || match[0];
                imgUrl = imgUrl.replace(/"/g, '').replace(/\\/g, '');
                
                // Filter for product images (skip tiny icons, logos, etc)
                if (imgUrl.includes('thule') && 
                    !imgUrl.includes('icon') && 
                    !imgUrl.includes('logo') &&
                    !imgUrl.includes('favicon') &&
                    !imgUrl.includes('sprite') &&
                    !imgUrl.includes('1x1') &&
                    !seenUrls.has(imgUrl)) {
                    seenUrls.add(imgUrl);
                    images.push(imgUrl);
                }
            }
        }

        // Also extract from srcset and data-src attributes
        const srcsetMatches = html.matchAll(/(?:srcset|data-src|src)=["']([^"']+thule[^"']+(?:\.jpg|\.png|\.webp)[^"']*)["']/gi);
        for (const match of srcsetMatches) {
            const urls = match[1].split(',').map(s => s.trim().split(' ')[0]);
            for (let imgUrl of urls) {
                if (imgUrl.startsWith('//')) imgUrl = 'https:' + imgUrl;
                if (imgUrl.includes('thule') && !seenUrls.has(imgUrl) && !imgUrl.includes('icon') && !imgUrl.includes('logo')) {
                    seenUrls.add(imgUrl);
                    images.push(imgUrl);
                }
            }
        }

        // Extract product description
        const descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
        const description = descMatch ? descMatch[1] : '';
        
        // Extract price if available
        const priceMatch = html.match(/\$[\d,]+\.?\d*/);
        const price = priceMatch ? priceMatch[0] : '';

        res.json({
            success: true,
            productName,
            description,
            price,
            images: [...new Set(images)].slice(0, 30) // Limit to 30 unique images
        });
    } catch (error) {
        console.error('Scrape error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Generate image from text
app.post('/api/generate', async (req, res) => {
    try {
        const { prompt, numImages = 1, imageSize = '1:1' } = req.body;
        
        const result = await apiCall('/nanobanana/generate', {
            method: 'POST',
            body: JSON.stringify({
                prompt,
                numImages: Math.min(Math.max(1, numImages), 4),
                type: 'TEXTTOIAMGE',
                image_size: imageSize,
                callBackUrl: `${getBaseUrl(req)}/api/callback`
            })
        });
        
        if (result.code === 200 && result.data?.taskId) {
            taskResults.set(result.data.taskId, { status: 'pending' });
        }
        
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Edit image with reference
app.post('/api/edit', async (req, res) => {
    try {
        const { prompt, imageUrls, numImages = 1, imageSize = '1:1' } = req.body;
        
        const result = await apiCall('/nanobanana/generate', {
            method: 'POST',
            body: JSON.stringify({
                prompt,
                numImages: Math.min(Math.max(1, numImages), 4),
                type: 'IMAGETOIAMGE',
                imageUrls,
                image_size: imageSize,
                callBackUrl: `${getBaseUrl(req)}/api/callback`
            })
        });
        
        if (result.code === 200 && result.data?.taskId) {
            taskResults.set(result.data.taskId, { status: 'pending' });
        }
        
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get task status
app.get('/api/task/:taskId', async (req, res) => {
    try {
        const result = await apiCall(`/nanobanana/record-info?taskId=${req.params.taskId}`);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Callback endpoint for task completion
app.post('/api/callback', (req, res) => {
    const { taskId, ...data } = req.body;
    if (taskId) {
        taskResults.set(taskId, { status: 'complete', data });
    }
    res.json({ success: true });
});

// Upload image and get URL
app.post('/api/upload', upload.single('image'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
    }
    const imageUrl = `/uploads/${req.file.filename}`;
    res.json({ url: imageUrl, filename: req.file.filename });
});

// Inpaint using OpenAI DALL-E
app.post('/api/inpaint', upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'mask', maxCount: 1 }
]), async (req, res) => {
    try {
        const { prompt } = req.body;
        const imageFile = req.files['image']?.[0];
        const maskFile = req.files['mask']?.[0];

        if (!imageFile || !maskFile) {
            return res.status(400).json({ error: 'Image and mask files are required' });
        }

        // Rename files to .png so OpenAI SDK sends correct MIME type
        const imagePng = imageFile.path.replace(/(\.[^.]*)?$/, '.png');
        const maskPng = maskFile.path.replace(/(\.[^.]*)?$/, '.png');
        if (imageFile.path !== imagePng) fs.renameSync(imageFile.path, imagePng);
        if (maskFile.path !== maskPng) fs.renameSync(maskFile.path, maskPng);

        console.log('Inpainting:', { prompt, image: imagePng, mask: maskPng });

        // Read files as buffers and create File objects with proper MIME type
        const imageBuffer = fs.readFileSync(imagePng);
        const maskBuffer = fs.readFileSync(maskPng);

        const response = await openai.images.edit({
            model: "gpt-image-1",
            image: new File([imageBuffer], 'image.png', { type: 'image/png' }),
            mask: new File([maskBuffer], 'mask.png', { type: 'image/png' }),
            prompt: prompt,
            n: 1,
            size: "auto",
            quality: "high",
        });

        // Clean up temp files
        try { fs.unlinkSync(imagePng); } catch(e) {}
        try { fs.unlinkSync(maskPng); } catch(e) {}

        // gpt-image-1 returns b64_json by default — save to file and serve locally
        const b64 = response.data?.[0]?.b64_json;
        const resultUrl = response.data?.[0]?.url;

        let imageUrl;
        if (b64) {
            const filename = `inpaint-${Date.now()}.png`;
            const savePath = path.join(uploadsDir, filename);
            fs.writeFileSync(savePath, Buffer.from(b64, 'base64'));
            imageUrl = `/uploads/${filename}`;
            console.log('Inpaint success (b64 saved):', imageUrl);
        } else if (resultUrl) {
            imageUrl = resultUrl;
            console.log('Inpaint success (url):', imageUrl);
        } else {
            return res.status(500).json({ error: 'No image returned from OpenAI' });
        }

        res.json({ success: true, imageUrl });
    } catch (error) {
        console.error('Inpaint error:', error?.message || error);
        // Clean up any temp files on error
        const imgPath = req.files['image']?.[0]?.path;
        const mskPath = req.files['mask']?.[0]?.path;
        if (imgPath) { try { fs.unlinkSync(imgPath); } catch(e) {} try { fs.unlinkSync(imgPath.replace(/(\.[^.]*)?$/, '.png')); } catch(e) {} }
        if (mskPath) { try { fs.unlinkSync(mskPath); } catch(e) {} try { fs.unlinkSync(mskPath.replace(/(\.[^.]*)?$/, '.png')); } catch(e) {} }
        res.status(500).json({ error: error?.message || 'Inpainting failed' });
    }
});

// Proxy image to avoid CORS issues
app.get('/api/proxy-image', async (req, res) => {
    try {
        const { url } = req.query;
        const response = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            }
        });
        const buffer = await response.arrayBuffer();
        const contentType = response.headers.get('content-type') || 'image/jpeg';
        res.set('Content-Type', contentType);
        res.set('Access-Control-Allow-Origin', '*');
        res.set('Cache-Control', 'public, max-age=86400');
        res.send(Buffer.from(buffer));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🍌 Thule Mockup Studio powered by NanoBanana Pro running on port ${PORT}`);
});
