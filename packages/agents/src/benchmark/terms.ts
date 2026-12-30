/** Whose test of the internet speed it is, and what the user agrees to before it (FR-10619). */
export const INTERNET_TERMS = {
  provider: "M-Lab (Measurement Lab)",
  privacyPolicy: "https://www.measurementlab.net/privacy/",
  /** About what 10 seconds down and 10 seconds up move at 1 Gbit/s, with the most it may overrun. */
  trafficMb: 3300,
  consent:
    "The internet speed test is run by M-Lab (Measurement Lab), an open research project. M-Lab publishes every result together with the server's public IP address, and that can't be undone. The test moves up to about 3.3 GB of traffic at 1 Gbit/s, down and up together, and more on a faster connection; your provider may count or bill it. M-Lab's privacy policy: https://www.measurementlab.net/privacy/",
} as const;
