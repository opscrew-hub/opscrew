<?php
// A request still in flight when the container is told to stop: it must finish.
sleep((int) ($_GET['seconds'] ?? 3));
echo "slow request done\n";
