<?php

namespace App\Controller;

use Symfony\Component\DependencyInjection\Attribute\Autowire;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpKernel\Attribute\AsController;
use Symfony\Component\HttpKernel\KernelInterface;
use Symfony\Component\Routing\Attribute\Route;

/** What the php-fpm smoke test checks from inside Symfony; the secret only as its SHA-256. */
#[AsController]
final class InfoController
{
    public function __construct(
        private readonly KernelInterface $kernel,
        #[Autowire('%kernel.secret%')] private readonly string $secret,
        #[Autowire('%env(DEFAULT_URI)%')] private readonly string $defaultUri,
    ) {
    }

    #[Route('/', name: 'info')]
    public function __invoke(): JsonResponse
    {
        return new JsonResponse([
            'uid' => posix_getuid(),
            'env' => $this->kernel->getEnvironment(),
            'debug' => $this->kernel->isDebug(),
            'cache_dir' => $this->kernel->getCacheDir(),
            'log_dir' => $this->kernel->getLogDir(),
            'secret_sha256' => hash('sha256', $this->secret),
            'default_uri' => $this->defaultUri,
        ]);
    }
}
