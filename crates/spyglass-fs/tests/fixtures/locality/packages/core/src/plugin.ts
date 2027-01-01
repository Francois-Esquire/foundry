export interface Plugin {
  run(): number;
  stop(): void;
}
