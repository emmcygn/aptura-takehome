export interface EmailPort {
  send(m: { to: string; subject: string; html: string; text: string }): Promise<void>;
}
