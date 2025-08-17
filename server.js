import { configDotenv } from "dotenv";
import express from "express";
import http from "http";
import cors from "cors";
import { Server } from "socket.io";
import axios from "axios";
import morgan from "morgan";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { ChromaClient } from "chromadb";

configDotenv();

// ---- App + Server ----
const app = express();
app.use(cors());
app.use(express.json());
app.use(morgan("dev"));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

// ---- Config ----
const PORT = process.env.PORT || 5100;
const CHROMA_URL = process.env.CHROMA_URL || "http://localhost:8001";
const GEMINI_API_KEY = process.env.GOOGLE_API_KEY;
const NEWS_API_KEY = process.env.NEWS_API_KEY;

// ---- Gemini ----
const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
const embeddingModel = new GoogleGenerativeAIEmbeddings({
  model: "models/embedding-001",
  apiKey: GEMINI_API_KEY,
});

// ---- Helpers ----
async function embedText(text) {
  return await embeddingModel.embedQuery(text);
}

// your Gemini embeddings function

// ---- Chroma SDK ----
const client = new ChromaClient({ path: "http://localhost:8000" });

// Create or get collection
async function ensureCollection(name) {
  let collection;
  try {
    collection = await client.getCollection({ name });
    console.log(`ℹ️ Collection '${name}' already exists.`);
  } catch {
    collection = await client.createCollection({
      name,
      metadata: { description: "News articles collection" },
    });
    console.log(`✅ Created collection '${name}'`);
  }
  return collection;
}

// Insert or upsert a news article

async function addNewsArticle(article) {
  const {
    article_id,
    title,
    description,
    ai_content,
    link,
    image_url,
    pubDate,
    creator,
    keywords,
    source_name,
    category,
    sentiment,
    ai_tag,
  } = article;

  if (!article_id || !title || !link) return;

  const textToEmbed = `${title}\n\n${description || ""}\n\n${ai_content || ""}`;

  const embedding = await embedText(textToEmbed);

  const collection = await ensureCollection("news");

  await collection.upsert({
    ids: [article_id],
    documents: [textToEmbed],
    embeddings: [embedding],
    metadatas: [
      {
        title: title || null,
        description: description || null,
        url: link || null,
        image: image_url || null,
        publishedAt: pubDate || null,
        creator: Array.isArray(creator) ? creator.join(", ") : creator || null,
        keywords: Array.isArray(keywords) ? keywords.join(", ") : keywords || null,
        source_name: source_name || null,
        category: Array.isArray(category) ? category.join(", ") : category || null,
        sentiment: typeof sentiment === "string" ? sentiment : JSON.stringify(sentiment) || null,
        ai_tag: Array.isArray(ai_tag) ? ai_tag.join(", ") : ai_tag || null,
      },
    ],
  });

  console.log(`✅ Inserted/Updated: ${title}`);
}


// Query collection
async function queryCollection(collectionName, query, k = 3) {
  const embedding = await embedText(query); // your Gemini embedding
  const collection = await ensureCollection(collectionName);

  const results = await collection.query({
    queryEmbeddings: [embedding], // ✅ correct key
    nResults: k,                  // also camelCase
  });

  return results;
}

// Example usage



async function generateAnswer(prompt) {
  const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });
  const result = await model.generateContent(prompt);
  return result.response.text();
}
const NEWSDATA_API_KEY = "pub_ce787da4b0b84a8baa3202aba54104de";
// ---- Worker: Fetch News and Insert into Chroma ----



// Run every 15 minutes
// setInterval(fetchAndStoreNews, 15000);
// fetchAndStoreNews(); // initial run

// ---- Socket.io ----
io.on("connection", (socket) => {
  console.log("Client connected:", socket.id);

  socket.on("ask", async ({ question }) => {
    try {
      socket.emit("progress", { stage: "retrieving", message: "Searching knowledge base..." });

      const results = await queryCollection("news", question, 3);

      const context = results.documents[0].join("\n---\n");
      const prompt = `Use the context to answer:\n${context}\n\nQ: ${question}\nA:`;

      const answer = await generateAnswer(prompt);

      socket.emit("answer", { answer, sources: results.documents[0] });
    } catch (err) {
      console.error(err);
      socket.emit("error", { message: err.message });
    }
  });

  socket.on("disconnect", () => console.log("Client disconnected:", socket.id));
});

// ---- API Test Route ----
app.get("/", (req, res) => {
  res.json({ msg: "CityPulse backend is running 🚀" });
});
app.post("/api/v1/news", async (req, res) => {
  try {
    const { articles } = req.body; // array of { title, description, content, url, ... }
    const collection = await ensureCollection("news");

    for (const art of articles) {
      const text = `${art.title}\n\n${art.description || ""}\n\n${art.content || ""}`;
      const embedding = await embedText(text);

      await collection.add({
        ids: [art.url],
        documents: [text],
        embeddings: [embedding],
        metadatas: [art],
      });
    }

    res.json({ success: true, message: "Articles added to Chroma" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// 2️⃣ Ask a question
app.post("/api/v1/ask", async (req, res) => {
  try {
    const { question } = req.body;
    if (!question) return res.status(400).json({ error: "Question is required" });

    const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });

    // 1️⃣ Detect category
    const categoryPrompt = `
Analyze the following question and return a single relevant news category (top, sports, technology, business, entertainment, health, science) in lowercase:
Question: ${question}
Category:
`;
    const categoryRes = await model.generateContent(categoryPrompt);
    const category = categoryRes.response.text().trim();
    console.log("Detected category:", category);

    // 2️⃣ Fetch news using detected category
    const url = `https://newsdata.io/api/1/latest?apikey=pub_ce787da4b0b84a8baa3202aba54104de&country=in&category=${encodeURIComponent(category)}`;
    const newsResponse = await axios.get(url);
    const articles = newsResponse.data.results || [];

    // 3️⃣ Filter news relevant to the question using Gemini
    const filterPrompt = `
You are given a question and a list of news articles. Return only the articles that are directly relevant to answering the question. Format the output as a JSON array of article summaries with title and link.

Question: ${question}
Articles: ${JSON.stringify(articles, null, 2)}

Filtered Articles:
`;
    const filterRes = await model.generateContent(filterPrompt);
    let filteredArticles = [];
    try {
      filteredArticles = JSON.parse(filterRes.response.text());
    } catch (err) {
      console.warn("Failed to parse filtered articles JSON, returning all articles.");
      filteredArticles = articles.map(a => ({ title: a.title, link: a.link }));
    }

    // 4️⃣ Embed question and query vector DB
    const embedding = await embedText(question);
    const collection = await ensureCollection("news");

    const results = await collection.query({
      queryEmbeddings: [embedding],
      nResults: 3,
    });

    // 5️⃣ Generate answer using filtered articles + vector DB context
    const contextText = filteredArticles.map(a => `${a.title}\n${a.link}`).join("\n---\n");
    const vectorContext = results.documents.flat().join("\n---\n");
    const prompt = `
Answer the question using the following context from news articles and vector database:

Filtered Articles:
${contextText}

Vector DB Context:
${vectorContext}

Question: ${question}
Answer:
`;

    const answerRes = await model.generateContent(prompt);

    res.json({
      question,
      detectedCategory: category,
      answer: answerRes.response.text(),
      filteredArticles,
      vectorDBSources: results.documents.flat(),
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.response?.data || err.message });
  }
});


// 3️⃣ Get all articles
app.get("/api/v1/news", async (req, res) => {
  try {
    const collection = await ensureCollection("news");

    // Fetch latest news from NewsData.io
    const url = `https://newsdata.io/api/1/latest?apikey=pub_ce787da4b0b84a8baa3202aba54104de&q=all`;
    const response = await axios.get(url);

    const articles = response.data.results || [];

    // Store articles in your collection
    for (const article of articles) {
      await addNewsArticle(article);
    }

    // Get all documents from collection and return
    const allDocs = await collection.get();
    res.json(allDocs);

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.response?.data || err.message });
  }
});
// ---- Start Server ----
server.listen(PORT, () => console.log(`🚀 Server running at http://localhost:${PORT}`));
