<?php
/**
 * Plugin Name: TEST stand-in for precision-ad-landing-pages
 * Description: Test bench only, never install on the site. Answers action=palp_lead the way the landing page script expects, and catches calls to the CRM webhook so nothing leaves the machine.
 */

// Same folder name as the real plugin, so it loads before pvw-ad-leads-to-crm, as on the site.
$pvw_test_mode = isset( $_SERVER['HTTP_X_TEST_MODE'] ) ? (string) $_SERVER['HTTP_X_TEST_MODE'] : '';

// 'early': the real plugin might answer at a very early priority.
$pvw_test_priority = 'early' === $pvw_test_mode ? -5000 : 10;
add_action( 'wp_ajax_nopriv_palp_lead', 'pvw_test_palp_lead', $pvw_test_priority );
add_action( 'wp_ajax_palp_lead', 'pvw_test_palp_lead', $pvw_test_priority );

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
	wp_insert_post(
		array(
			'post_type'   => 'post',
			'post_status' => 'private',
			'post_title'  => 'Ad lead',
		)
	);
	wp_send_json_success( array( 'saved' => true ) );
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
			'response' => array( 'code' => 422, 'message' => 'Unprocessable Entity' ),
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
	function () {
		if ( isset( $_GET['test_ping'] ) ) {
			wp_send_json( array( 'ok' => true, 'php' => PHP_VERSION, 'active' => function_exists( 'pvw_alc_payload' ) ) );
		}
		if ( isset( $_GET['test_dump'] ) ) {
			$retries = array();
			foreach ( (array) _get_cron_array() as $ts => $hooks ) {
				if ( isset( $hooks['pvw_alc_retry'] ) ) {
					foreach ( $hooks['pvw_alc_retry'] as $event ) {
						$retries[] = array( 'in' => $ts - time(), 'args' => $event['args'] );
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
			wp_clear_scheduled_hook( 'pvw_alc_retry' );
			foreach ( $retries as $r ) {
				wp_unschedule_hook( 'pvw_alc_retry' );
			}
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
