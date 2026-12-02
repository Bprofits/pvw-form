<?php
/**
 * Plugin Name: TEST stand-in for precision-ad-landing-pages
 * Description: Test bench only, never install on the site. Answers action=palp_lead the way the landing page script expects, and catches calls to the CRM webhook so nothing leaves the machine.
 */

// Same folder name as the real plugin, so it loads before pvw-ad-leads-to-crm, as on the site.
// Request headers pick a behaviour (test/ad-leads-to-crm.mjs sends them):
//   X-Test-Mode: reject         her form refuses the lead
//                clean-buffers  her handler closes every output buffer before answering
//                early          her handler runs before ours on the ajax hook
//                init           her handler answers on init, before any ajax hook
//                late-buffer    another plugin opens an output buffer at shutdown, before ours runs
//   X-Test-CRM: down            the CRM call fails like a timeout
//   X-Test-Display: on          PHP errors are printed into the page (WordPress turns that off for ajax)
//   X-Test-Warn: on             a warning is printed while our add-on runs at shutdown
$pvw_test_mode = isset( $_SERVER['HTTP_X_TEST_MODE'] ) ? (string) $_SERVER['HTTP_X_TEST_MODE'] : '';

if ( isset( $_SERVER['HTTP_X_TEST_DISPLAY'] ) ) {
	ini_set( 'display_errors', '1' ); // phpcs:ignore WordPress.PHP.IniSet
	error_reporting( E_ALL ); // phpcs:ignore WordPress.PHP.DevelopmentFunctions
}

if ( 'init' === $pvw_test_mode ) {
	add_action(
		'init',
		function () {
			if ( wp_doing_ajax() && isset( $_POST['action'] ) && 'palp_lead' === $_POST['action'] ) {
				pvw_test_palp_lead();
			}
		}
	);
} else {
	$pvw_test_priority = 'early' === $pvw_test_mode ? -5000 : 10;
	add_action( 'wp_ajax_nopriv_palp_lead', 'pvw_test_palp_lead', $pvw_test_priority );
	add_action( 'wp_ajax_palp_lead', 'pvw_test_palp_lead', $pvw_test_priority );
}

function pvw_test_palp_lead() {
	$mode = isset( $_SERVER['HTTP_X_TEST_MODE'] ) ? (string) $_SERVER['HTTP_X_TEST_MODE'] : '';
	if ( ! empty( $_POST['palp_hp'] ) ) {
		wp_send_json_success(); // Bots get a quiet fake success.
	}
	if ( 'reject' === $mode || empty( $_POST['emailaddress'] ) ) {
		wp_send_json_error( array( 'message' => 'Please fill in every field.' ) );
	}
	if ( 'clean-buffers' === $mode ) {
		while ( ob_get_level() ) {
			ob_end_clean();
		}
	}
	if ( 'late-buffer' === $mode ) {
		add_action(
			'shutdown',
			function () {
				ob_start();
			},
			-10
		);
	}
	wp_insert_post(
		array(
			'post_type'   => 'post',
			'post_status' => 'private',
			'post_title'  => 'Ad lead',
		)
	);
	wp_send_json_success( array( 'saved' => true ) );
}

if ( isset( $_SERVER['HTTP_X_TEST_WARN'] ) ) {
	add_filter(
		'pvw_alc_webhook_url',
		function ( $url ) {
			echo 'LEAK';
			trigger_error( 'test warning while the add-on runs', E_USER_WARNING ); // phpcs:ignore WordPress.PHP.DevelopmentFunctions
			return $url;
		}
	);
}

// Catch the CRM call. X-Test-CRM: down makes it fail like a timeout.
add_filter(
	'pre_http_request',
	function ( $pre, $args, $url ) {
		if ( false === strpos( $url, 'leadconnectorhq.com' ) ) {
			return $pre;
		}
		$calls   = get_option( 'pvw_test_calls', array() );
		$calls[] = array(
			'url'     => $url,
			'method'  => $args['method'],
			'headers' => $args['headers'],
			'timeout' => $args['timeout'],
			'body'    => $args['body'],
		);
		update_option( 'pvw_test_calls', $calls, false );
		if ( isset( $_SERVER['HTTP_X_TEST_CRM'] ) && 'down' === $_SERVER['HTTP_X_TEST_CRM'] ) {
			return new WP_Error( 'http_request_failed', 'cURL error 28: Operation timed out' );
		}
		return array(
			'headers'  => array(),
			'body'     => '{"status":"Success: test request received"}',
			'response' => array(
				'code'    => 422,
				'message' => 'Unprocessable Entity',
			),
			'cookies'  => array(),
			'filename' => null,
		);
	},
	10,
	3
);

// Test endpoints on the front end.
add_action(
	'init',
	function () use ( $pvw_test_mode ) {
		if ( isset( $_GET['test_ping'] ) ) {
			wp_send_json(
				array(
					'ok'     => true,
					'php'    => PHP_VERSION,
					'wp'     => get_bloginfo( 'version' ),
					'active' => function_exists( 'pvw_alc_payload' ),
					'mode'   => $pvw_test_mode,
				)
			);
		}
		if ( isset( $_GET['test_dump'] ) ) {
			$retries = array();
			foreach ( (array) _get_cron_array() as $ts => $hooks ) {
				if ( isset( $hooks['pvw_alc_retry'] ) ) {
					foreach ( $hooks['pvw_alc_retry'] as $event ) {
						$retries[] = array(
							'in'   => $ts - time(),
							'args' => $event['args'],
						);
					}
				}
			}
			$out = array(
				'calls'   => get_option( 'pvw_test_calls', array() ),
				'log'     => get_option( 'pvw_alc_log', array() ),
				'retries' => $retries,
			);
			delete_option( 'pvw_test_calls' );
			delete_option( 'pvw_alc_log' );
			wp_unschedule_hook( 'pvw_alc_retry' );
			wp_send_json( $out );
		}
		if ( isset( $_GET['test_run_retry'] ) ) {
			$payload = json_decode( wp_unslash( $_POST['payload'] ), true );
			do_action( 'pvw_alc_retry', $payload, (int) $_POST['attempt'] );
			wp_send_json( array( 'ran' => true ) );
		}
		if ( isset( $_GET['test_admin_page'] ) ) {
			pvw_alc_log( 'fleet-wraps-edmonton', 'closing', 'sent to the CRM (422)' );
			pvw_alc_log( 'ppf-full-front', 'header', 'skipped: bot (hidden field filled)' );
			wp_set_current_user( 1 );
			ob_start();
			pvw_alc_admin_page();
			$html = ob_get_clean();
			delete_option( 'pvw_alc_log' );
			wp_send_json( array( 'html' => $html ) );
		}
	}
);
