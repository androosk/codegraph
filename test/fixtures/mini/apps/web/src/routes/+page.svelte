<script lang="ts">
	import { Button, loadBook } from '$lib';

	let title = $state<string | null>(null);

	async function refresh() {
		title = await loadBook('42');
	}
</script>

<Button label={title ?? 'load'} />
<button onclick={refresh}>refresh</button>
