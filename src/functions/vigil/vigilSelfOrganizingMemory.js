import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';

const LINK_THRESHOLD = 0.3; // minimum keyword overlap to create a link
const MAX_LINKS_PER_MEMORY = 8; // cap to prevent over-connection

function computeKeywordOverlap(keywordsA, keywordsB) {
  if (!keywordsA?.length || !keywordsB?.length) return 0;
  const setA = new Set(keywordsA.map(k => k.toLowerCase()));
  const setB = new Set(keywordsB.map(k => k.toLowerCase()));
  const intersection = [...setA].filter(k => setB.has(k)).length;
  const union = new Set([...setA, ...setB]).size;
  return intersection / union; // Jaccard similarity
}

function computeTagOverlap(tagsA, tagsB) {
  if (!tagsA?.length || !tagsB?.length) return 0;
  const setA = new Set(tagsA.map(t => t.toLowerCase()));
  const setB = new Set(tagsB.map(t => t.toLowerCase()));
  const intersection = [...setA].filter(t => setB.has(t)).length;
  return intersection / Math.max(setA.size, setB.size);
}

function computeLinkStrength(memoryA, memoryB) {
  const keywordSim = computeKeywordOverlap(memoryA.keywords, memoryB.keywords);
  const tagSim = computeTagOverlap(memoryA.tags, memoryB.tags);
  const typeBonus = memoryA.type === memoryB.type ? 0.1 : 0;
  const importanceWeight = (memoryB.importance || 5) / 10;
  return (keywordSim * 0.6) + (tagSim * 0.3) + typeBonus + (importanceWeight * 0.1);
}

function deriveRelationType(memA, memB, strength) {
  if (memA.type === memB.type && strength > 0.7) return "same_layer_high_affinity";
  if (memA.type === "episodic" && memB.type === "semantic") return "instance_of";
  if (memA.type === "semantic" && memB.type === "episodic") return "generalizes";
  if (memA.type === "procedural") return "procedure_for";
  if (memB.type === "architectural_decision") return "informed_by";
  if (strength > 0.6) return "strongly_related";
  if (strength > 0.4) return "related";
  return "weakly_linked";
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json();
    const { newMemoryId, dryRun = false } = body;

    if (!newMemoryId) {
      return Response.json({ error: 'Missing newMemoryId' }, { status: 400 });
    }

    const results = {
      memoryId: newMemoryId,
      linksCreated: [],
      linksConsidered: 0,
      dryRun
    };

    // Load the new memory
    const newMemory = await base44.entities.VigilMemory.get(newMemoryId);
    if (!newMemory) {
      return Response.json({ error: `Memory ${newMemoryId} not found` }, { status: 404 });
    }

    // Load existing memories for comparison
    const allMemories = await base44.entities.VigilMemory.list();
    const candidates = allMemories.filter(m => m.id !== newMemoryId && (m.importance || 0) >= 3);

    results.linksConsidered = candidates.length;

    // Score all candidates
    const scored = candidates
      .map(candidate => ({
        memory: candidate,
        strength: computeLinkStrength(newMemory, candidate)
      }))
      .filter(s => s.strength >= LINK_THRESHOLD)
      .sort((a, b) => b.strength - a.strength)
      .slice(0, MAX_LINKS_PER_MEMORY);

    if (scored.length === 0) {
      results.note = "No memories met link threshold — this memory is genuinely novel";
      return Response.json(results);
    }

    // Build relational links array
    const newLinks = scored.map(s => ({
      entity: s.memory.title,
      entity_id: s.memory.id,
      relation: deriveRelationType(newMemory, s.memory, s.strength),
      strength: Math.round(s.strength * 100) / 100,
      timestamp: new Date().toISOString()
    }));

    results.linksCreated = newLinks;

    if (!dryRun) {
      // Update the new memory with its discovered links
      const existingLinks = newMemory.relational_links || [];
      await base44.entities.VigilMemory.update(newMemoryId, {
        relational_links: [...existingLinks, ...newLinks],
        pattern_metadata: {
          ...(newMemory.pattern_metadata || {}),
          self_organized: true,
          organization_timestamp: new Date().toISOString(),
          links_discovered: newLinks.length
        }
      });

      // Update linked memories (bidirectional)
      for (const link of newLinks) {
        const linkedMemory = await base44.entities.VigilMemory.get(link.entity_id);
        if (linkedMemory) {
          const reverseLinks = linkedMemory.relational_links || [];
          const alreadyLinked = reverseLinks.some(r => r.entity_id === newMemoryId);
          if (!alreadyLinked) {
            await base44.entities.VigilMemory.update(link.entity_id, {
              relational_links: [...reverseLinks, {
                entity: newMemory.title,
                entity_id: newMemoryId,
                relation: "referenced_by",
                strength: link.strength,
                timestamp: new Date().toISOString()
              }]
            });
          }
        }
      }
    }

    return Response.json(results);
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
});
