import { ChromaClient } from "chromadb";

const client = new ChromaClient({ path: "http://localhost:8000" });

async function test() {
  try {
    console.log("📡 Checking collections...");
    const collections = await client.listCollections();
    console.log("Collections:", collections);

    console.log("\n📡 Getting 'news' collection...");
    let newsCollection;
    try {
      newsCollection = await client.getCollection({ name: "news" });
    } catch (e) {
      console.log("⚠️ 'news' collection not found, creating it...");
      newsCollection = await client.createCollection({ name: "news" });
    }

    console.log("News collection:", newsCollection);

  } catch (err) {
    console.error("❌ Error:", err.message);
  }
}

test();
