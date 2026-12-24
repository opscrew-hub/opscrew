/**
 * What the kernel writes to /dev/kmsg when it ends a program for lack of memory. The lines of
 * `V1`, `V2` and `UNIT` are real ones: cgroup v1 on a 5.15 kernel, cgroup v2 on GitHub's Ubuntu 24.04
 * machine. No test runs a whole server out of memory, so `serverWide` is written as
 * `dump_oom_victim` and `__oom_kill_process` in the kernel's mm/oom_kill.c print it.
 */

/** The run's own container on cgroup v1, and the kill of a program in it. */
export const V1 = {
  id: "246d3beda656dbb81c1576db2f15101c3f09c0b5a3864bd3215a82aae436a409",
  kill: [
    "4,3422,19286748202,-;head invoked oom-killer: gfp_mask=0x500cc2(GFP_HIGHUSER|__GFP_ACCOUNT), order=0, oom_score_adj=0",
    "6,3457,19286749159,-;Memory cgroup stats for /docker/246d3beda656dbb81c1576db2f15101c3f09c0b5a3864bd3215a82aae436a409:",
    "6,3464,19286749192,-;oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=246d3beda656dbb81c1576db2f15101c3f09c0b5a3864bd3215a82aae436a409,mems_allowed=0,oom_memcg=/docker/246d3beda656dbb81c1576db2f15101c3f09c0b5a3864bd3215a82aae436a409,task_memcg=/docker/246d3beda656dbb81c1576db2f15101c3f09c0b5a3864bd3215a82aae436a409,task=tail,pid=149723,uid=0",
    "3,3465,19286749299,-;Memory cgroup out of memory: Killed process 149723 (tail) total-vm:33968kB, anon-rss:31468kB, file-rss:1292kB, shmem-rss:0kB, UID:0 pgtables:104kB oom_score_adj:0",
  ],
};

/** A container on cgroup v2, and the kills of two programs in it, one right after the other. */
export const V2 = {
  id: "f44924391990dd42e418784362ce5f093e6fe9832272689048be1961f890d43f",
  kill: [
    "4,1325,128110065,-;tail invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0",
    "6,1460,128110253,-;oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=docker-f44924391990dd42e418784362ce5f093e6fe9832272689048be1961f890d43f.scope,mems_allowed=0,oom_memcg=/system.slice/docker-f44924391990dd42e418784362ce5f093e6fe9832272689048be1961f890d43f.scope,task_memcg=/system.slice/docker-f44924391990dd42e418784362ce5f093e6fe9832272689048be1961f890d43f.scope,task=tail,pid=2565,uid=0",
    "3,1461,128110261,-;Memory cgroup out of memory: Killed process 2565 (tail) total-vm:36232kB, anon-rss:31896kB, file-rss:2160kB, shmem-rss:0kB, UID:0 pgtables:116kB oom_score_adj:0",
  ],
  next: [
    "4,1462,128111028,-;head invoked oom-killer: gfp_mask=0x500cc2(GFP_HIGHUSER|__GFP_ACCOUNT), order=0, oom_score_adj=0",
    "6,1585,128113235,-;oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=docker-f44924391990dd42e418784362ce5f093e6fe9832272689048be1961f890d43f.scope,mems_allowed=0,oom_memcg=/system.slice/docker-f44924391990dd42e418784362ce5f093e6fe9832272689048be1961f890d43f.scope,task_memcg=/system.slice/docker-f44924391990dd42e418784362ce5f093e6fe9832272689048be1961f890d43f.scope,task=sh,pid=2532,uid=0",
    "3,1586,128113248,-;Memory cgroup out of memory: Killed process 2532 (sh) total-vm:4588kB, anon-rss:144kB, file-rss:2388kB, shmem-rss:0kB, UID:0 pgtables:44kB oom_score_adj:0",
  ],
};

/** A program outside Docker on the same machine as {@link V2}, over the limit of its own unit. */
export const UNIT = [
  "4,1745,128353993,-;tail invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0",
  "6,1855,128354197,-;oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=scratch-oom.service,mems_allowed=0,oom_memcg=/system.slice/scratch-oom.service,task_memcg=/system.slice/scratch-oom.service,task=tail,pid=2702,uid=0",
  "3,1856,128354208,-;Memory cgroup out of memory: Killed process 2702 (tail) total-vm:38144kB, anon-rss:32148kB, file-rss:1880kB, shmem-rss:0kB, UID:0 pgtables:116kB oom_score_adj:0",
];

/** The whole server is out of memory, and the kernel ends a program in the container `cgroup`. */
export const serverWide = (cgroup: string, from: number): string[] => [
  `4,${from},128400000,-;java invoked oom-killer: gfp_mask=0x140cca(GFP_HIGHUSER_MOVABLE|__GFP_COMP), order=0, oom_score_adj=0`,
  `6,${from + 80},128400100,-;oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=user.slice,mems_allowed=0,global_oom,task_memcg=${cgroup},task=sysbench,pid=3001,uid=0`,
  `3,${from + 81},128400110,-;Out of memory: Killed process 3001 (sysbench) total-vm:338144kB, anon-rss:232148kB, file-rss:1880kB, shmem-rss:0kB, UID:0 pgtables:616kB oom_score_adj:1000`,
];
