<script lang="ts">
	import { Server } from '@lucide/svelte';
	import ServerStatus from '$lib/components/app/connection/ServerStatus.svelte';
	import { t } from '$lib/i18n';
	import { policyTransitions } from '$lib/motion/transitions';
	import { getMotionPolicy } from '$lib/motion/policy.svelte';
	const { fade } = policyTransitions(getMotionPolicy());

	interface Props {
		class?: string;
		message?: string;
	}

	let { class: className = '', message = t('server.initializingConnection') }: Props = $props();
</script>

<div class="flex h-full items-center justify-center {className}">
	<div class="text-center">
		<div class="mb-4" in:fade={{ durationToken: 'splash' }}>
			<div class="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-muted">
				<Server class="h-8 w-8 animate-pulse text-muted-foreground" />
			</div>

			<h2 class="mb-2 text-xl font-semibold">{t('server.connectingToServer')}</h2>

			<p class="text-sm text-muted-foreground">
				{message}
			</p>
		</div>

		<div class="mt-4">
			<ServerStatus class="justify-center" />
		</div>
	</div>
</div>
