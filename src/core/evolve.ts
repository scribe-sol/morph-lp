import { decode, GENE_COUNT, Genes } from "./genome.js";
import { MarketPath } from "./market.js";
import { presetGrid } from "./presets.js";
import { makeRng } from "./rng.js";
import { DEFAULT_SIM, score, Score, SimParams } from "./sim.js";

/**
 * The evolution loop: generate shapes → score them against markets →
 * keep the elite → breed (crossover) → mutate → repeat.
 */
export interface EvolveOpts {
  population: number;
  generations: number;
  elite: number;
  tournament: number;
  mutationRate: number; // per-gene probability
  mutationSigma: number; // starting step size (decays over the run)
  immigrants: number; // fresh random genomes per generation, keeps diversity
  riskAversion: number;
  seed: number;
  seedWithPresets: boolean;
  sim: SimParams;
}

export const DEFAULT_EVOLVE: EvolveOpts = {
  population: 48,
  generations: 40,
  elite: 4,
  tournament: 3,
  mutationRate: 0.25,
  mutationSigma: 0.12,
  immigrants: 3,
  riskAversion: 0.5,
  seed: 7,
  seedWithPresets: true,
  sim: DEFAULT_SIM,
};

export interface Individual {
  genes: Genes;
  score: Score;
  origin: string; // preset name, "random", "child", "immigrant"
}

export interface GenerationReport {
  generation: number;
  best: Individual;
  meanFitness: number;
  diversity: number; // mean per-gene std across the population
  population: Individual[];
}

export function* evolve(train: MarketPath[], opts: Partial<EvolveOpts> = {}): Generator<GenerationReport> {
  const o = { ...DEFAULT_EVOLVE, ...opts, sim: { ...DEFAULT_SIM, ...(opts.sim ?? {}) } };
  const rng = makeRng(o.seed);
  const randomGenes = (): Genes => Array.from({ length: GENE_COUNT }, () => rng.next());
  const evaluate = (genes: Genes, origin: string): Individual => ({
    genes,
    origin,
    score: score(decode(genes), train, o.sim, o.riskAversion),
  });

  // Generation 0: Meteora presets + randoms
  let pop: Individual[] = [];
  if (o.seedWithPresets) for (const p of presetGrid()) if (pop.length < o.population / 2) pop.push(evaluate(p.genes, p.name));
  while (pop.length < o.population) pop.push(evaluate(randomGenes(), "random"));

  const pick = (): Individual => {
    let best = pop[rng.int(pop.length)];
    for (let i = 1; i < o.tournament; i++) {
      const c = pop[rng.int(pop.length)];
      if (c.score.fitness > best.score.fitness) best = c;
    }
    return best;
  };

  for (let gen = 0; gen < o.generations; gen++) {
    pop.sort((a, b) => b.score.fitness - a.score.fitness);
    const mean = pop.reduce((s, i) => s + i.score.fitness, 0) / pop.length;
    let div = 0;
    for (let g = 0; g < GENE_COUNT; g++) {
      const m = pop.reduce((s, i) => s + i.genes[g], 0) / pop.length;
      div += Math.sqrt(pop.reduce((s, i) => s + (i.genes[g] - m) ** 2, 0) / pop.length);
    }
    yield { generation: gen, best: pop[0], meanFitness: mean, diversity: div / GENE_COUNT, population: pop };

    // step size anneals so early search explores and late search refines
    const sigma = o.mutationSigma * (1 - 0.7 * (gen / Math.max(1, o.generations - 1)));
    const next: Individual[] = pop.slice(0, o.elite);
    for (let i = 0; i < o.immigrants; i++) next.push(evaluate(randomGenes(), "immigrant"));
    while (next.length < o.population) {
      const a = pick().genes, b = pick().genes;
      const child: Genes = new Array(GENE_COUNT);
      for (let g = 0; g < GENE_COUNT; g++) {
        // BLX-α blend crossover
        const lo = Math.min(a[g], b[g]), hi = Math.max(a[g], b[g]);
        const d = (hi - lo) * 0.3;
        let v = lo - d + rng.next() * (hi - lo + 2 * d);
        if (rng.next() < o.mutationRate) v += sigma * rng.normal();
        // reflect at the boundaries
        if (v < 0) v = -v;
        if (v > 1) v = 2 - v;
        child[g] = Math.min(1, Math.max(0, v));
      }
      next.push(evaluate(child, "child"));
    }
    pop = next;
  }
  pop.sort((a, b) => b.score.fitness - a.score.fitness);
  const mean = pop.reduce((s, i) => s + i.score.fitness, 0) / pop.length;
  yield { generation: o.generations, best: pop[0], meanFitness: mean, diversity: 0, population: pop };
}

export function runToEnd(train: MarketPath[], opts: Partial<EvolveOpts> = {}, onGen?: (r: GenerationReport) => void) {
  let last: GenerationReport | undefined;
  const history: { generation: number; best: number; mean: number; genes: Genes }[] = [];
  for (const r of evolve(train, opts)) {
    last = r;
    history.push({ generation: r.generation, best: r.best.score.fitness, mean: r.meanFitness, genes: r.best.genes });
    onGen?.(r);
  }
  return { final: last!, history };
}
